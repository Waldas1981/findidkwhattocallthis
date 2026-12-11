/* ============================================================
   app.js — UI wiring for BASEHUNT
   Modules: hunt map · slime lab · screenshot intel · ID vault
   All state stays in this page. Nothing is uploaded.
   ============================================================ */

import { computePosterior, recommendNextMeasurement } from './lib/bayes.js';
import { drawMap, formatM } from './lib/maprender.js';
import { bearingTo, dist, intersectRays, intersectRayRing, yawDir, pitchFromHorizon } from './lib/triangulation.js';
import { isBedrockSlimeChunk, isJavaSlimeChunk, parseSeed, findSlimeClusters } from './lib/slime.js';
import { SUSPICIOUS_BLOCKS, SUSPICIOUS_ENTITIES, analyseRun, evidencePackage, BASE_SIGNATURES } from './lib/detect.js';

const $ = (s, r = document) => r.querySelector(s);
/** Never throw on a missing element — readouts must be able to fail soft. */
const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt; };
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/* ------------------------------ toasts ------------------------------ */
function toast(msg) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; }, 2200);
  setTimeout(() => t.remove(), 2600);
}
async function copyText(txt, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(txt);
    toast(label + ' → clipboard');
  } catch {
    // Fallback for browsers without clipboard permission
    const ta = document.createElement('textarea');
    ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast(label + ' → clipboard'); }
    catch { toast('Copy failed — select the text manually'); }
    ta.remove();
  }
}

/* ================================================================
   1 · HUNT ENGINE
   ================================================================ */
const hunt = {
  sites: [],
  prior: { density: 0.25, spread: 1200 },
  view: { x: 0, z: 0, zoom: 1 },
  extent: 3000,
  n: 150,
  posterior: null,
  selected: null,
  hover: null,
  tick: 0,
  nextId: 1,
  mode: 'ring',
};

const huntCanvas = $('#huntCanvas');

function logLine(msg) {
  const log = $('#log');
  const d = document.createElement('div');
  const now = new Date();
  d.innerHTML = `<time>${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}</time>${msg}`;
  log.prepend(d);
  while (log.children.length > 40) log.lastChild.remove();
}

function recompute() {
  if (!hunt.sites.length) {
    hunt.posterior = null;
    renderHunt();
    return;
  }
  const n = hunt.n;
  hunt.posterior = computePosterior({
    extent: hunt.extent,
    n,
    prior: hunt.prior,
    sites: hunt.sites,
  });
  renderHunt();
}

let rafPending = false;
let rafHandle = 0;
function renderHunt() {
  if (rafPending) return;
  rafPending = true;
  rafHandle = requestAnimationFrame(() => {
    rafPending = false;
    const p = hunt.posterior;
    drawMap(huntCanvas, {
      extent: hunt.extent,
      view: hunt.view,
      sites: hunt.sites,
      posterior: p,
      selectedSite: hunt.selected,
      hover: hunt.hover,
      hotspots: p ? p.best.slice(0, 3) : [],
      tick: hunt.tick,
    });
    updateReadouts();
  });
}

function updateReadouts() {
  const p = hunt.posterior;
  $('#siteCount').textContent = `${hunt.sites.length} SITE${hunt.sites.length === 1 ? '' : 'S'}`;
  if (!p) {
    $('#peakP').textContent = '—';
    $('#entropy').textContent = '—';
    $('#massPct').textContent = '—';
    $('#gridInfo').textContent = '—';
    $('#confBar').style.width = '0%';
    $('#candList').innerHTML = '<div class="empty-state">No evidence yet.<br>Add a ring or bearing — or load the demo intel.</div>';
    $('#nextMove').hidden = true;
    return;
  }
  $('#peakP').textContent = (p.max * 100).toFixed(1) + '%';
  $('#solverTag').textContent = p.best.length ? `${p.best.length} ZONE${p.best.length === 1 ? '' : 'S'}` : 'NO ZONES';
  $('#entropy').textContent = p.entropyBits.toFixed(1);
  $('#massPct').textContent = p.massPct.toFixed(1) + '%';
  $('#gridInfo').textContent = `${p.n}²`;
  $('#gridSub').textContent = `${p.n * p.n} cells · ${(2 * p.extent / 1000).toFixed(0)} km²`;
  $('#confBar').style.width = clamp((p.max - 0.02) / 0.98 * 100, 2, 100) + '%';

  $('#candList').innerHTML = p.best.length ? p.best.map((c, i) => `
    <div class="cand">
      <span class="rank">${i + 1}</span>
      <span class="coords">x ${Math.round(c.x)} · z ${Math.round(c.z)}</span>
      <span class="p" title="probability of the specific spot">${(c.p * 100).toFixed(1)}%</span>
      <button class="copy" data-copy-coords="${Math.round(c.x)},${Math.round(c.z)}" title="Copy coordinates" aria-label="Copy coordinates">⧉</button>
    </div>
    <div class="cand-meta">walk here · zone holds ${(c.mass * 100).toFixed(1)}% of all probability · slop ≈ ±${Math.round(c.radius)} m</div>`).join('')
    : '<div class="empty-state">No zone clears half the peak probability.<br>Add a measurement to sharpen the field.</div>';

  // next measurement recommendation (throttled: only when sites change)
  if (hunt.sites.length >= 1) {
    const rec = recommendNextMeasurement({
      extent: hunt.extent, n: 70, prior: hunt.prior, sites: hunt.sites,
    });
    if (rec) {
      $('#nextMove').hidden = false;
      const m = rec.measure;
      const spot = `x ${Math.round(rec.hotspot.x)}, z ${Math.round(rec.hotspot.z)}`;
      const factor = rec.gainBits > 0.15 ? `${(2 ** rec.gainBits).toFixed(1)}×` : 'barely';
      if (m.family === 'ring') {
        $('#nextMoveText').textContent =
          `Get a distance reading to anything near ${spot}. A clean range fix there would cut the search area by ${factor}.`;
      } else {
        $('#nextMoveText').textContent =
          `Take a bearing from ${spot} toward the target zone. A clean sightline from that angle cuts the search area by ${factor}.`;
      }
      $('#nextMoveSub').textContent = `${rec.assumption} Expected gain ${rec.gainBits.toFixed(1)} bits ≈ ${factor} fewer places to look.`;
    } else {
      $('#nextMove').hidden = true;
    }
  } else {
    $('#nextMove').hidden = true;
  }
}

function updateHoverReadout() {
  const h = $('#hoverReadout');
  if (!hunt.hover) { h.textContent = 'x — · z — · p —'; return; }
  let p = null;
  const post = hunt.posterior;
  if (post) {
    const step = (2 * post.extent) / post.n;
    const i = Math.floor((hunt.hover.x + post.extent) / step);
    const j = Math.floor((hunt.hover.z + post.extent) / step);
    if (i >= 0 && j >= 0 && i < post.n && j < post.n) p = post.prob[j * post.n + i];
  }
  h.textContent = `x ${Math.round(hunt.hover.x)} · z ${Math.round(hunt.hover.z)} · p ${p != null ? (p * 100).toFixed(1) + '%' : '—'}`;
}

function addSite(site) {
  hunt.sites.push({ ...site, id: hunt.nextId++ });
  logLine(`+ ${site.family} @ (${Math.round(site.x)}, ${Math.round(site.z)})`);
  recompute();
}

function setupHuntInputs() {
  // Slider live labels + fills
  const bind = (id, out, fmt = (v) => v) => {
    const el = $('#' + id);
    if (!el) return;
    const upd = () => {
      const v = parseFloat(el.value);
      $('#' + out).textContent = fmt(v);
      const pct = (v - el.min) / (el.max - el.min) * 100;
      el.style.setProperty('--fill', pct + '%');
    };
    el.addEventListener('input', upd);
    upd();
  };
  bind('ringX', 'ringXv'); bind('ringZ', 'ringZv');
  bind('ringD', 'ringDv'); bind('ringTol', 'ringTolv'); bind('ringW', 'ringWv');
  bind('rayX', 'rayXv'); bind('rayZ', 'rayZv');
  bind('rayYaw', 'rayYawv'); bind('raySig', 'raySigv'); bind('rayR', 'rayRv'); bind('rayW', 'rayWv');
  bind('priorD', 'priorDv', (v) => v.toFixed(2));
  bind('priorS', 'priorSv', (v) => Math.round(v));

  // input events for raw number fields
  ['ringX', 'ringZ', 'ringD', 'ringTol'].forEach((id) => $('#' + id).addEventListener('input', () => {
    hunt.mode = 'ring';
  }));

  // Add buttons
  $('#addRing').addEventListener('click', () => {
    const x = parseFloat($('#ringX').value) || 0;
    const z = parseFloat($('#ringZ').value) || 0;
    const d = parseFloat($('#ringD').value);
    const tol = parseFloat($('#ringTol').value);
    const weight = parseFloat($('#ringW').value);
    addSite({ family: 'ring', x, z, d, tol, weight });
    toast('Ring added — posterior updated');
  });
  $('#addRay').addEventListener('click', () => {
    const x = parseFloat($('#rayX').value) || 0;
    const z = parseFloat($('#rayZ').value) || 0;
    const yaw = parseFloat($('#rayYaw').value);
    const sigma = parseFloat($('#raySig').value);
    const maxRange = parseFloat($('#rayR').value);
    const weight = parseFloat($('#rayW').value);
    addSite({ family: 'ray', x, z, yaw, sigma, maxRange, weight });
    toast('Bearing added — posterior updated');
  });

  // Tabs
  $$('[data-site-mode]').forEach((b) => b.addEventListener('click', () => {
    hunt.mode = b.dataset.siteMode;
    $$('[data-site-mode]').forEach((o) => {
      o.classList.toggle('on', o === b);
      o.setAttribute('aria-selected', o === b ? 'true' : 'false');
    });
    $('[data-pane="ring"]').hidden = hunt.mode !== 'ring';
    $('[data-pane="ray"]').hidden = hunt.mode !== 'ray';
    $('#mapMode').textContent = hunt.mode === 'ring'
      ? 'MODE: RING · click the map to set the observer position'
      : 'MODE: BEARING · click the map to aim from an observer';
  }));

  // Priors
  $('#priorD').addEventListener('input', (e) => {
    hunt.prior.density = parseFloat(e.target.value);
    recompute();
  });
  $('#priorS').addEventListener('input', (e) => {
    hunt.prior.spread = parseFloat(e.target.value);
    recompute();
  });

  // Clear / demo / share
  $('#clearAll').addEventListener('click', () => {
    hunt.sites = [];
    hunt.posterior = null;
    hunt.selected = null;
    $('#nextMove').hidden = true;
    logLine('all evidence cleared');
    recompute();
    toast('Cleared');
  });

  $('#loadDemo').addEventListener('click', () => {
    hunt.sites = [];
    // A believable story: ring fix from a ravine, two bearings from same tower,
    // one triangulated sighting. Not a magic answer — a demo of the model.
    const demo = [
      { family: 'ring', x: 0, z: 0, d: 1200, tol: 160, weight: 1 },
      { family: 'ray', x: 0, z: 0, yaw: -38, sigma: 5, maxRange: 2600, weight: 1 },
      { family: 'ray', x: 300, z: -420, yaw: 25, sigma: 4, maxRange: 2600, weight: 1.2 },
    ];
    demo.forEach((s) => { hunt.sites.push({ ...s, id: hunt.nextId++ }); });
    logLine('demo intel loaded — 1 ring + 2 bearings');
    recompute();
    $('#peakP').animate?.([{ opacity: 0.3 }, { opacity: 1 }], { duration: 400 });
    toast('Demo loaded');
  });

  $('#shareBtn').addEventListener('click', () => {
    const payload = btoa(JSON.stringify({
      s: hunt.sites.map(({ id, ...rest }) => rest),
      p: hunt.prior,
      v: { x: hunt.view.x, z: hunt.view.z, zoom: hunt.view.zoom },
    }));
    const url = `${location.origin}${location.pathname}#d=${payload}`;
    copyText(url, 'Share link copied');
  });

  // copy coordinate buttons (delegated)
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-copy-coords]');
    if (btn) copyText(`/tp @s ${btn.dataset.copyCoords.replace(',', ' ~ ')}`.replace('~ 0', ''), 'tp command copied');
  });

  // Map interactions -------------------------------------------------
  let drag = null;
  const posFromEvent = (ev) => {
    const r = huntCanvas.getBoundingClientRect();
    const W = r.width, H = r.height;
    const pxPerM = Math.min(W, H) / (2 * hunt.extent / hunt.view.zoom);
    const x = (ev.clientX - r.left - W / 2) / pxPerM + hunt.view.x;
    const z = (ev.clientY - r.top - H / 2) / pxPerM + hunt.view.z;
    return { x, z };
  };

  huntCanvas.addEventListener('pointerdown', (e) => {
    huntCanvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, z: e.clientY, vx: hunt.view.x, vz: hunt.view.z, moved: false };
  });
  huntCanvas.addEventListener('pointermove', (e) => {
    const p = posFromEvent(e);
    hunt.hover = p;
    if (drag) {
      const r = huntCanvas.getBoundingClientRect();
      const pxPerM = Math.min(r.width, r.height) / (2 * hunt.extent / hunt.view.zoom);
      const dx = e.clientX - drag.x, dz = e.clientY - drag.z;
      if (Math.hypot(dx, dz) > 3) drag.moved = true;
      hunt.view.x = drag.vx - dx / pxPerM;
      hunt.view.z = drag.vz - dz / pxPerM;
      $('#viewReadout').textContent = `zoom ${hunt.view.zoom.toFixed(1)}× · pan ${Math.round(hunt.view.x)}, ${Math.round(hunt.view.z)}`;
    }
    updateHoverReadout();
    renderHunt();
  });
  huntCanvas.addEventListener('pointerup', (e) => {
    const wasDrag = drag?.moved;
    drag = null;
    if (wasDrag) return;
    const p = posFromEvent(e);
    if (hunt.mode === 'ring') {
      // place the observer at the click, keep the current distance
      $('#ringX').value = Math.round(p.x);
      $('#ringZ').value = Math.round(p.z);
      $('#ringXv').textContent = Math.round(p.x);
      $('#ringZv').textContent = Math.round(p.z);
      toast('Observer set from map click');
    } else {
      // aim a bearing: from current observer toward the click
      const ox = parseFloat($('#rayX').value) || 0;
      const oz = parseFloat($('#rayZ').value) || 0;
      const yaw = bearingTo(ox, oz, p.x, p.z);
      $('#rayYaw').value = Math.round(yaw);
      $('#rayYawv').textContent = Math.round(yaw);
      $('#rayYaw').style.setProperty('--fill', ((yaw + 180) / 360 * 100) + '%');
      toast(`Bearing → ${Math.round(yaw)}°`);
    }
  });
  huntCanvas.addEventListener('pointerleave', () => { hunt.hover = null; renderHunt(); });

  huntCanvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const before = posFromEvent(e);
    hunt.view.zoom = clamp(hunt.view.zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12), 0.35, 12);
    const after = posFromEvent(e);
    // keep the point under the cursor stationary
    hunt.view.x += before.x - after.x;
    hunt.view.z += before.z - after.z;
    $('#viewReadout').textContent = `zoom ${hunt.view.zoom.toFixed(1)}×`;
    renderHunt();
  }, { passive: false });

  $('#zoomIn').addEventListener('click', () => { hunt.view.zoom = clamp(hunt.view.zoom * 1.25, 0.35, 12); renderHunt(); });
  $('#zoomOut').addEventListener('click', () => { hunt.view.zoom = clamp(hunt.view.zoom / 1.25, 0.35, 12); renderHunt(); });
  $('#zoomReset').addEventListener('click', () => {
    hunt.view = { x: 0, z: 0, zoom: 1 };
    $('#viewReadout').textContent = 'zoom 1.0×';
    renderHunt();
  });

  // keyboard pan
  window.addEventListener('keydown', (e) => {
    if (e.target.matches('input, textarea, select')) return;
    const k = e.key.toLowerCase();
    const stepM = 120 / hunt.view.zoom;
    if (k === 'arrowleft') hunt.view.x -= stepM;
    else if (k === 'arrowright') hunt.view.x += stepM;
    else if (k === 'arrowup') hunt.view.z -= stepM;
    else if (k === 'arrowdown') hunt.view.z += stepM;
    else return;
    e.preventDefault();
    renderHunt();
  });

  // Shared state from URL
  try {
    if (location.hash.startsWith('#d=')) {
      const data = JSON.parse(atob(decodeURIComponent(location.hash.slice(3))));
      if (Array.isArray(data.s)) {
        hunt.sites = data.s.map((s) => ({ ...s, id: hunt.nextId++ }));
        if (data.p) hunt.prior = data.p;
        if (data.v) hunt.view = data.v;
        logLine('shared intel restored from link');
        recompute();
      }
    }
  } catch { /* ignore malformed share links */ }
}

/* ================================================================
   1b · RECON DETECTOR
   ================================================================ */
const SITUATIONS = [
  ['openCaveSystem', 'Reachable cave mouth nearby', 15],
  ['litByPlayer', 'Player-placed lighting, not natural', 40],
  ['torchTrail', 'Torches in a deliberate line', 30],
  ['surfaceHints', 'Farm, path or build hints on the surface', 25],
  ['freshDurability', 'Blocks look recently placed', 10],
];

const reconState = { blocks: new Set(), entities: new Set(), flags: {} };

function checkRow(id, label, weight, group) {
  const el = document.createElement('label');
  el.className = 'check-item';
  el.innerHTML = `<input type="checkbox" data-group="${group}" value="${id}"><span>${label}</span><b>+${weight}</b>`;
  return el;
}

function setupRecon() {
  const bc = $('#blockChecks'), ec = $('#entityChecks'), sc = $('#situationChecks');
  if (!bc) return;
  // show the most telling clues first, cap the list so it stays scannable
  SUSPICIOUS_BLOCKS.slice().sort((a, b) => b.w - a.w).slice(0, 12).forEach((b) => {
    bc.appendChild(checkRow(b.id, b.why.split(' — ')[0], b.w, 'block'));
  });
  SUSPICIOUS_ENTITIES.slice().sort((a, b) => b.w - a.w).slice(0, 8).forEach((e) => {
    ec.appendChild(checkRow(e.id, e.why.split(' — ')[0], e.w, 'entity'));
  });
  SITUATIONS.forEach(([k, label, w]) => sc.appendChild(checkRow(k, label, w, 'flag')));

  const onChange = () => {
    reconState.blocks.clear(); reconState.entities.clear(); reconState.flags = {};
    $$('#blockChecks input:checked').forEach((i) => reconState.blocks.add(i.value));
    $$('#entityChecks input:checked').forEach((i) => reconState.entities.add(i.value));
    $$('#situationChecks input:checked').forEach((i) => { reconState.flags[i.value] = true; });
    updateRecon();
  };
  document.addEventListener('change', (e) => {
    if (e.target.closest('#blockChecks, #entityChecks, #situationChecks')) onChange();
  });

  $('#sendRiskPrior')?.addEventListener('click', async () => {
    const res = analyseRun(makeRun());
    const pkg = evidencePackage(res.score);
    hunt.prior = { ...pkg.prior };
    $('#priorD').value = pkg.prior.density;
    $('#priorDv').textContent = pkg.prior.density.toFixed(2);
    $('#priorS').value = Math.min(4000, pkg.prior.spread);
    $('#priorSv').textContent = Math.min(4000, Math.round(pkg.prior.spread));
    $('#priorD').style.setProperty('--fill', ((pkg.prior.density - 0.02) / 0.58 * 100) + '%');
    $('#priorS').style.setProperty('--fill', ((Math.min(4000, pkg.prior.spread) - 200) / 3800 * 100) + '%');
    recompute();
    logLine(`recon verdict ${res.score}/100 → prior set to ${pkg.prior.density}`);
    toast('Prior applied to the search map');
    document.getElementById('hunt')?.scrollIntoView({ behavior: 'smooth' });
  });

  updateRecon();
}

function makeRun() {
  return {
    blocks: [...reconState.blocks],
    entities: [...reconState.entities],
    openCaveSystem: !!reconState.flags.openCaveSystem,
    litByPlayer: !!reconState.flags.litByPlayer,
    torchTrail: !!reconState.flags.torchTrail,
    surfaceHints: !!reconState.flags.surfaceHints,
    freshDurability: !!reconState.flags.freshDurability,
  };
}

function updateRecon() {
  const res = analyseRun(makeRun());
  $('#riskScore').textContent = String(res.score);
  const pkg = evidencePackage(res.score);
  const colour = res.score >= 70 ? 'var(--lime)' : res.score >= 45 ? 'var(--cyan)' : res.score >= 20 ? 'var(--amber)' : 'var(--dim)';
  $('#riskScore').style.color = colour;
  $('#riskLabel').textContent = res.risk;
  $('#riskLabel').style.color = colour;
  $('#riskBar').style.width = res.score + '%';
  $('#riskBar').style.background = colour;
  $('#riskFindings').innerHTML = res.findings.length
    ? res.findings.map((f) => `<div>${f}</div>`).join('')
    : '<div class="dim" style="font-size:12px">Nothing ticked yet.</div>';
  $('#riskAdviceText').textContent = pkg.note;
}

/* ================================================================
   2 · SLIME LAB/* ================================================================
   2 · SLIME LAB
   ================================================================ */
const slime = {
  edition: 'bedrock',
  seed: null,
  cx: 0, cz: 0, r: 24,
  toggles: { grid: true, hatch: true, labels: true, cluster: true },
  marker: null,
  hoverChunk: null,
};

const slimeCanvas = $('#slimeCanvas');

function slimeAt(cx, cz) {
  if (slime.edition === 'bedrock') return isBedrockSlimeChunk(cx, cz);
  return slime.seed != null ? isJavaSlimeChunk(slime.seed, cx, cz) : false;
}

function drawSlime() {
  const canvas = slimeCanvas;
  const W = Math.round(canvas.clientWidth || 900);
  const H = Math.round(W * 0.72);
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#03080a';
  ctx.fillRect(0, 0, W, H);

  const chunks = slime.r * 2 + 1;
  const size = Math.floor(Math.min(W, H) / chunks);
  const originX = (W - size * chunks) / 2;
  const originY = (H - size * chunks) / 2;
  const x0 = slime.cx - slime.r, z0 = slime.cz - slime.r;

  let hits = 0;
  const clusterSet = new Set();
  if (slime.toggles.cluster) {
    findSlimeClusters({ edition: slime.edition, seed: slime.seed, cx: slime.cx, cz: slime.cz }, slime.r, 6)
      .filter((c) => c.size > 1)
      .forEach((c) => clusterSet.add(`${c.cx},${c.cz}`));
  }

  for (let j = 0; j < chunks; j++) {
    for (let i = 0; i < chunks; i++) {
      const cx = x0 + i, cz = z0 + j;
      const isSlime = slimeAt(cx, cz);
      if (isSlime) hits++;
      const px = originX + i * size, py = originY + j * size;
      ctx.fillStyle = isSlime ? '#1e6f33' : '#0b1a12';
      ctx.fillRect(px, py, size, size);
      if (isSlime && slime.toggles.hatch) {
        ctx.strokeStyle = 'rgba(168,255,78,0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        const gap = Math.max(4, size / 3);
        for (let d = -size; d < size; d += gap) {
          ctx.moveTo(px + d, py + size);
          ctx.lineTo(px + d + size, py);
        }
        ctx.save();
        ctx.beginPath();
        ctx.rect(px, py, size, size);
        ctx.clip();
        ctx.stroke();
        ctx.restore();
      }
      if (slime.toggles.grid) {
        ctx.strokeStyle = 'rgba(146,255,87,0.10)';
        ctx.strokeRect(px + 0.5, py + 0.5, size, size);
      }
      if (clusterSet.has(`${cx},${cz}`) && isSlime) {
        ctx.strokeStyle = 'rgba(70,227,255,0.9)';
        ctx.lineWidth = 2;
        ctx.strokeRect(px + 1, py + 1, size - 2, size - 2);
      }
      if (slime.toggles.labels && size > 22 && i % 2 === 0 && j % 2 === 0) {
        ctx.fillStyle = 'rgba(139,160,151,0.45)';
        ctx.font = `${Math.max(7, Math.min(9, size * 0.28))}px ui-monospace, monospace`;
        ctx.fillText(`${cx},${cz}`, px + 3, py + size - 3);
      }
      if (slime.marker && slime.marker.cx === cx && slime.marker.cz === cz) {
        ctx.strokeStyle = '#eaffd0';
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 2;
        ctx.strokeRect(px + 2, py + 2, size - 4, size - 4);
        ctx.setLineDash([]);
      }
      if (slime.hoverChunk && slime.hoverChunk.cx === cx && slime.hoverChunk.cz === cz) {
        ctx.strokeStyle = 'rgba(255,255,255,0.8)';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(px + 1, py + 1, size - 2, size - 2);
      }
    }
  }

  // crosshair at the centred chunk
  const cpx = originX + slime.r * size + size / 2;
  const cpy = originY + slime.r * size + size / 2;
  ctx.strokeStyle = 'rgba(255,180,84,0.8)';
  ctx.beginPath();
  ctx.moveTo(cpx - 10, cpy); ctx.lineTo(cpx + 10, cpy);
  ctx.moveTo(cpx, cpy - 10); ctx.lineTo(cpx, cpy + 10);
  ctx.stroke();

  const total = chunks * chunks;
  $('#slimeCount').textContent = String(hits);
  $('#slimeDensity').textContent = ((hits / total) * 100).toFixed(2) + '%';

  const clusters = findSlimeClusters({ edition: slime.edition, seed: slime.seed, cx: slime.cx, cz: slime.cz }, slime.r, 4);
  $('#clusterList').innerHTML = clusters.length
    ? clusters.map((c, i) => `<div>${i + 1}. chunk ${c.cx}, ${c.cz} · ${c.size} chunk${c.size > 1 ? 's' : ''} · x ${c.cx * 16 + 8}, z ${c.cz * 16 + 8}</div>`).join('')
    : '<div>No clusters in view — widen the radius.</div>';
  slime.clusters = clusters;
}

function setupSlime() {
  const ed = $('#slimeEdition');
  ed.addEventListener('change', () => {
    slime.edition = ed.value;
    $('#seedField').hidden = ed.value !== 'java';
    $('#slimeEditionTag').textContent = ed.value.toUpperCase();
    if (ed.value === 'java' && !slime.seed) toast('Java needs a seed — paste one above');
    drawSlime();
  });
  $('#slimeSeed').addEventListener('input', (e) => {
    slime.seed = parseSeed(e.target.value);
    e.target.style.borderColor = slime.seed === null && e.target.value.trim() ? 'var(--red)' : '';
    drawSlime();
  });
  ['slimeCX', 'slimeCZ'].forEach((id) => $('#' + id).addEventListener('input', (e) => {
    slime[id === 'slimeCX' ? 'cx' : 'cz'] = parseInt(e.target.value, 10) || 0;
    drawSlime();
  }));
  $('#slimeR').addEventListener('input', (e) => {
    slime.r = parseInt(e.target.value, 10);
    $('#slimeRv').textContent = slime.r;
    e.target.style.setProperty('--fill', ((slime.r - 6) / 42 * 100) + '%');
    drawSlime();
  });
  $$('[data-slimetoggle]').forEach((c) => c.addEventListener('click', () => {
    const k = c.dataset.slimetoggle;
    slime.toggles[k] = !slime.toggles[k];
    c.classList.toggle('on', slime.toggles[k]);
    drawSlime();
  }));

  slimeCanvas.addEventListener('pointermove', (e) => {
    const r = slimeCanvas.getBoundingClientRect();
    const W = r.width, H = r.height;
    const chunks = slime.r * 2 + 1;
    const size = Math.min(W, H) / chunks;
    const originX = (W - size * chunks) / 2, originY = (H - size * chunks) / 2;
    const i = Math.floor((e.clientX - r.left - originX) / size);
    const j = Math.floor((e.clientY - r.top - originY) / size);
    if (i < 0 || j < 0 || i >= chunks || j >= chunks) { slime.hoverChunk = null; return; }
    const cx = slime.cx - slime.r + i, cz = slime.cz - slime.r + j;
    slime.hoverChunk = { cx, cz };
    $('#slimeReadout').textContent = `chunk ${cx}, ${cz} · block x ${cx * 16}, z ${cz * 16} · ${slimeAt(cx, cz) ? 'SLIME' : 'no slime'}`;
    drawSlime();
  });
  slimeCanvas.addEventListener('pointerleave', () => { slime.hoverChunk = null; drawSlime(); });
  slimeCanvas.addEventListener('click', () => {
    if (!slime.hoverChunk) return;
    slime.marker = slime.hoverChunk;
    const { cx, cz } = slime.marker;
    copyText(`/tp @s ${cx * 16 + 8} 39 ${cz * 16 + 8}`, 'Farm-centre tp copied');
    drawSlime();
  });
  $('#copyClusters').addEventListener('click', () => {
    if (!slime.clusters?.length) return toast('No cluster to copy');
    const c = slime.clusters[0];
    copyText(`/tp @s ${c.cx * 16 + 8} 39 ${c.cz * 16 + 8}`, `Cluster ${c.cx},${c.cz} tp copied`);
  });
}

/* ================================================================
   3 · SCREENSHOT INTEL
   ================================================================ */
let pitchState = { horizonFrac: 0.5 };
let rulerState = { p1: null, p2: null };

function loadImage(file, imgEl, onLoad) {
  if (!file || !file.type.startsWith('image/')) return toast('That is not an image');
  const url = URL.createObjectURL(file);
  imgEl.onload = () => { onLoad(imgEl); };
  imgEl.src = url;
}

function updatePitch() {
  const img = $('#pitchImg');
  const box = $('#horizonBox');
  if (!img.naturalWidth) return;
  box.style.display = 'block';
  const { fovH } = { fovH: parseFloat($('#fovH').value) };
  const w = img.naturalWidth, h = img.naturalHeight;
  const crossY = h / 2;
  const horizonY = h * pitchState.horizonFrac;
  const r = pitchFromHorizon({ fovH, w, h, crossY, horizonY });
  $('#horizonLine').style.top = (pitchState.horizonFrac * 100) + '%';
  $('#crossLine').style.top = '50%';
  $('#imgSize').textContent = `${w} × ${h}`;
  $('#fovV').textContent = r.fovV.toFixed(1) + '°';
  $('#pitchOut').textContent = `${r.pitch >= 0 ? '+' : ''}${r.pitch.toFixed(1)}° ${r.pitch > 0.5 ? '(looking down)' : r.pitch < -0.5 ? '(looking up)' : '(level)'}`;
  $('#focalOut').textContent = r.focalPx.toFixed(0) + ' px';
}

function setupPitchTool() {
  const drop = $('#pitchDrop');
  const file = $('#pitchFile');
  drop.addEventListener('click', () => file.click());
  file.addEventListener('change', () => file.files[0] && loadImage(file.files[0], $('#pitchImg'), () => updatePitch()));
  ['dragover', 'dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.toggle('over', ev === 'dragover');
    if (ev === 'drop' && e.dataTransfer.files[0]) loadImage(e.dataTransfer.files[0], $('#pitchImg'), () => updatePitch());
  }));
  $('#horizonBox').addEventListener('click', (e) => {
    const img = $('#pitchImg');
    if (!img.naturalWidth) return;
    const rect = img.getBoundingClientRect();
    pitchState.horizonFrac = clamp((e.clientY - rect.top) / rect.height, 0.01, 0.99);
    updatePitch();
  });
  $('#fovH').addEventListener('change', updatePitch);
}

function updateRuler() {
  const img = $('#rulerImg');
  const H = parseFloat($('#rulerHpx').value);
  const fov = parseFloat($('#rulerFov').value);
  const span = parseFloat($('#rulerSpan').value);
  const real = parseFloat($('#rulerReal').value) || 1;
  const f = H / (2 * Math.tan((fov * Math.PI) / 360));
  $('#rulerHpxv').textContent = H.toFixed(0);
  $('#rulerFovv').textContent = fov.toFixed(1);
  $('#rulerSpanv').textContent = span.toFixed(0);
  if (img?.naturalWidth) {
    // map measured fraction-of-image to pixels
    const spanPx = span / 1000 * img.naturalHeight; // slider 0..2000 ≈ 0..200% of image height
    const ang = 2 * Math.atan(spanPx / (2 * f)) * 180 / Math.PI;
    const d = spanPx > 0 ? real * f / spanPx : Infinity;
    $('#rulerAng').textContent = spanPx > 0 ? ang.toFixed(2) + '°' : '—';
    $('#rulerDist').textContent = spanPx > 0 ? d.toFixed(1) + ' blocks' : '—';
  } else {
    const ang = 2 * Math.atan(span / (2 * f)) * 180 / Math.PI;
    $('#rulerAng').textContent = span > 0 ? ang.toFixed(2) + '°' : '—';
    $('#rulerDist').textContent = span > 0 ? (real * f / span).toFixed(1) + ' blocks' : '—';
  }
}

function setupRuler() {
  const drop = $('#rulerDrop');
  const file = $('#rulerFile');
  drop.addEventListener('click', () => file.click());
  file.addEventListener('change', () => file.files[0] && loadImage(file.files[0], $('#rulerImg'), () => {
    $('#rulerBox').style.display = 'block';
    $('#rulerHpx').value = $('#rulerImg').naturalHeight;
    updateRuler();
  }));
  ['dragover', 'dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.toggle('over', ev === 'dragover');
    if (ev === 'drop' && e.dataTransfer.files[0]) loadImage(e.dataTransfer.files[0], $('#rulerImg'), () => {
      $('#rulerBox').style.display = 'block';
      $('#rulerHpx').value = $('#rulerImg').naturalHeight;
      updateRuler();
    });
  }));
  ['rulerHpx', 'rulerFov', 'rulerSpan', 'rulerReal'].forEach((id) => $('#' + id).addEventListener('input', updateRuler));
  $('#rulerBox').addEventListener('click', (e) => {
    const img = $('#rulerImg');
    if (!img.naturalWidth) return;
    const rect = img.getBoundingClientRect();
    const y = clamp((e.clientY - rect.top) / rect.height, 0, 1);
    if (!rulerState.p1 || (rulerState.p1 != null && rulerState.p2 != null)) {
      rulerState = { p1: y, p2: null };
      $('#rulerLine').style.top = (y * 100) + '%';
      $('#rulerLine2').style.display = 'none';
    } else {
      rulerState.p2 = y;
      $('#rulerLine').style.top = (Math.min(rulerState.p1, y) * 100) + '%';
      $('#rulerLine2').style.top = (Math.max(rulerState.p1, y) * 100) + '%';
      $('#rulerLine2').style.display = 'block';
      const spanPx = Math.abs(rulerState.p2 - rulerState.p1) * img.naturalHeight;
      // slider maps 0..2000 to 0..2× image height
      const sliderVal = clamp(Math.round(spanPx / img.naturalHeight * 1000), 1, 2000);
      $('#rulerSpan').value = sliderVal;
      updateRuler();
      toast(`Measured ${spanPx.toFixed(0)} px`);
    }
  });
}

/* ------------------------- ender-eye solver ------------------------- */
function drawEyeScene() {
  const c = $('#eyeCanvas');
  const W = 480, H = 360;
  if (c.width !== W) { c.width = W; c.height = H; }
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#03080a';
  ctx.fillRect(0, 0, W, H);
  const e1 = { x: +$('#eye1x').value || 0, z: +$('#eye1z').value || 0, yaw: +$('#eye1y').value || 0 };
  const e2 = { x: +$('#eye2x').value || 0, z: +$('#eye2z').value || 0, yaw: +$('#eye2y').value || 0 };
  const sol = intersectRays(e1.x, e1.z, e1.yaw, e2.x, e2.z, e2.yaw);
  const pad = 40;
  const xs = [e1.x, e2.x, sol.x], zs = [e1.z, e2.z, sol.z];
  const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
  const span = Math.max(maxX - minX, maxZ - minZ, 400);
  const scale = (Math.min(W, H) - pad * 2) / span;
  // +z is south = down, consistent with the hunt map
  const toPx = (x, z) => [
    pad + (x - minX) * scale + ((Math.min(W, H) - pad * 2) - (maxX - minX) * scale) / 2,
    pad + (z - minZ) * scale + ((Math.min(W, H) - pad * 2) - (maxZ - minZ) * scale) / 2,
  ];

  const rayTo = (o, yaw, len) => {
    const d = yawDir(yaw);
    return toPx(o.x + d.x * len, o.z + d.z * len);
  };
  const len = span * 1.6;
  ctx.strokeStyle = 'rgba(70,227,255,0.75)';
  ctx.beginPath();
  const [a1x, a1y] = toPx(e1.x, e1.z), [b1x, b1y] = rayTo(e1, e1.yaw, len);
  ctx.moveTo(a1x, a1y); ctx.lineTo(b1x, b1y);
  ctx.stroke();
  ctx.beginPath();
  const [a2x, a2y] = toPx(e2.x, e2.z), [b2x, b2y] = rayTo(e2, e2.yaw, len);
  ctx.moveTo(a2x, a2y); ctx.lineTo(b2x, b2y);
  ctx.stroke();
  const good = sol.stable;
  const fixTxt = Math.round(sol.x) + ', ' + Math.round(sol.z);
  $('#eyeFix').textContent = fixTxt;
  $('#eyeFix').style.color = good ? 'var(--lime)' : 'var(--red)';
  $('#eyeCond').textContent = sol.cond.toFixed(3) + (good ? ' · usable' : ' · too shallow');
  $('#eyeCond').style.color = good ? 'var(--cyan)' : 'var(--red)';
  const [sx, sy] = toPx(sol.x, sol.z);
  ctx.strokeStyle = good ? 'rgba(168,255,78,1)' : 'rgba(255,84,112,1)';
  ctx.beginPath(); ctx.arc(sx, sy, 6, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = good ? 'rgba(168,255,78,0.9)' : 'rgba(255,84,112,0.9)';
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillText('FIX ' + fixTxt, sx + 10, sy + 3);
  [[e1, 'A'], [e2, 'B']].forEach(([o, lbl]) => {
    const [px, py] = toPx(o.x, o.z);
    ctx.fillStyle = '#e8f2ea';
    ctx.beginPath(); ctx.arc(px, py, 4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'rgba(232,242,234,0.6)';
    ctx.fillText(lbl, px + 8, py + 3);
  });
  $('#eyeDist').textContent = dist(e1.x, e1.z, sol.x, sol.z).toFixed(0) + ' blocks';
  $('#eyeNote').textContent = good
    ? `The two sightings meet at ${Math.abs(sol.angleBetween).toFixed(0)}°. Throw from a wider angle to tighten the fix.`
    : `These rays are nearly parallel (${Math.abs(sol.angleBetween).toFixed(0)}°) — the answer would be garbage. Move at least a few hundred blocks and throw again.`;
}

function setupEyeTool() {
  ['eye1x', 'eye1z', 'eye1y', 'eye2x', 'eye2z', 'eye2y'].forEach((id) => {
    $('#' + id).addEventListener('input', () => {
      if (id.endsWith('y')) { $('#' + id + 'v').textContent = $('#' + id).value; }
      const el = $('#' + id);
      if (id.endsWith('y')) el.style.setProperty('--fill', ((+el.value + 180) / 360 * 100) + '%');
      drawEyeScene();
    });
  });
  $('#solveEye').addEventListener('click', () => {
    drawEyeScene();
    toast('Rays solved');
    const e1 = { x: +$('#eye1x').value, z: +$('#eye1z').value, yaw: +$('#eye1y').value };
    const e2 = { x: +$('#eye2x').value, z: +$('#eye2z').value, yaw: +$('#eye2y').value };
    const sol = intersectRays(e1.x, e1.z, e1.yaw, e2.x, e2.z, e2.yaw);
    if (sol.stable) {
      hunt.sites.push({ id: hunt.nextId++, family: 'ray', x: e1.x, z: e1.z, yaw: e1.yaw, sigma: 3, maxRange: 2000, weight: 1 });
      hunt.sites.push({ id: hunt.nextId++, family: 'ray', x: e2.x, z: e2.z, yaw: e2.yaw, sigma: 3, maxRange: 2000, weight: 1 });
      logLine(`ender-eye fix sent to map: ${Math.round(sol.x)}, ${Math.round(sol.z)}`);
      recompute();
      document.getElementById('hunt')?.scrollIntoView({ behavior: 'smooth' });
    }
  });
  drawEyeScene();
}

/* ---------------------------- tool tabs ---------------------------- */
function setupTabs() {
  $$('[data-tool]').forEach((tab) => tab.addEventListener('click', () => {
    $$('[data-tool]').forEach((t) => { t.classList.toggle('on', t === tab); t.setAttribute('aria-selected', t === tab ? 'true' : 'false'); });
    $$('[data-pane-tool]').forEach((p) => p.classList.toggle('on', p.dataset.paneTool === tab.dataset.tool));
  }));
}

/* ================================================================
   3a · WORKED EXAMPLE
   ================================================================ */
function setupWorked() {
  const ids = ['wx', 'wz', 'we', 'wr'];
  ids.forEach((id) => {
    const el = $('#' + id);
    if (!el) return;
    el.addEventListener('input', () => {
      const v = parseFloat(el.value);
      $('#' + id + 'v').textContent = v;
      el.style.setProperty('--fill', ((v - el.min) / (el.max - el.min) * 100) + '%');
      drawWorked();
    });
    el.style.setProperty('--fill', ((parseFloat(el.value) - el.min) / (el.max - el.min) * 100) + '%');
  });
  drawWorked();
}

function drawWorked() {
  const canvas = $('#workedCanvas');
  if (!canvas) return;
  const tx = parseFloat($('#wx').value), tz = parseFloat($('#wz').value);
  const be = parseFloat($('#we').value), re = parseFloat($('#wr').value);

  const A = { x: 0, z: 0 }, B = { x: 1000, z: 0 };
  const trueYawA = bearingTo(A.x, A.z, tx, tz);
  const trueYawB = bearingTo(B.x, B.z, tx, tz);
  const trueDist = dist(A.x, A.z, tx, tz);
  const yawA = trueYawA + be;
  const yawB = trueYawB - be;            // opposite-sign error is realistic
  const distMeas = Math.max(20, trueDist * (1 + re / 100));

  // Two bearings → intersection
  const rayFix = intersectRays(A.x, A.z, yawA, B.x, B.z, yawB);
  const rayErr = Math.hypot(rayFix.x - tx, rayFix.z - tz);

  // Bearing A + range from A → ray × ring
  const ringHit = intersectRayRing(A.x, A.z, yawA, A.x, A.z, distMeas, Math.max(20, distMeas * 0.06));
  let ringFix = null, ringErr = null;
  if (ringHit.hit) {
    // choose the interval end nearest the true point (we're illustrating, not solving)
    let bestPt = null, bestD = Infinity;
    for (const [t0, t1] of ringHit.intervals) {
      for (const t of [t0, t1]) {
        const p = { x: yawDir(yawA).x * t, z: yawDir(yawA).z * t };
        const dd = Math.hypot(p.x - tx, p.z - tz);
        if (dd < bestD) { bestD = dd; bestPt = p; }
      }
    }
    ringFix = bestPt; ringErr = bestD;
  }

  const f = (v) => Math.round(v).toLocaleString('en-GB');
  $('#workedFormula').innerHTML =
`<span class="cm">// true bearing, computed only to grade the answer</span>
A → base   yaw = atan2(−Δx, Δz) = ${trueYawA.toFixed(1)}°
B → base   yaw = atan2(−Δx, Δz) = ${trueYawB.toFixed(1)}°
range A→base            d = √(Δx² + Δz²) = ${f(trueDist)} m

<span class="cm">// what the observers actually reported</span>
A bearing  ${yawA.toFixed(1)}°  (± ${Math.abs(be)}° error)
B bearing  ${yawB.toFixed(1)}°  (± ${Math.abs(be)}° error)
A range    ${f(distMeas)} m  (${re > 0 ? '+' : ''}${re}% error)

<span class="cm">// two bearings: solve t and s, then intersect</span>
t = (Δ × v̂)/(û × v̂) = ${rayFix.cond > 0.05 ? (rayFix.cond).toFixed(3) : '…'}
fix = (${f(rayFix.x)}, ${f(rayFix.z)})   error = ${f(rayErr)} m`;

  $('#wRayFix').textContent = `${f(rayFix.x)}, ${f(rayFix.z)}`;
  $('#wRayErr').textContent = `${rayErr.toFixed(0)} m`;
  $('#wRayErr').style.color = rayErr < 60 ? 'var(--lime)' : rayErr < 200 ? 'var(--amber)' : 'var(--red)';
  $('#wRingFix').textContent = ringFix ? `${f(ringFix.x)}, ${f(ringFix.z)}` : 'no fix';
  $('#wRingErr').textContent = ringErr != null ? `${ringErr.toFixed(0)} m` : '—';
  $('#wRingErr').style.color = ringErr != null && ringErr < 60 ? 'var(--lime)' : 'var(--amber)';
  $("#workedNote").textContent = rayFix.cond < 0.15
    ? `The bearings meet at only ${Math.abs(rayFix.angleBetween).toFixed(0)}° — nearly parallel. Conditioning |sin θ| = ${rayFix.cond.toFixed(2)}, so every 1° of bearing error moves the fix by roughly ${(trueDist / Math.max(0.1, rayFix.cond) * 0.0174).toFixed(0)} m here. Walk to the side and measure again.`
    : `The bearings meet at ${Math.abs(rayFix.angleBetween).toFixed(0)}° (conditioning ${rayFix.cond.toFixed(2)}). A ${Math.abs(be)}° bearing error costs ≈ ${f(rayErr)} m at this range; range error moves the ring fix by ≈ ${Math.abs(re)}% of ${f(trueDist)} m.`;

  // ---- draw ----
  const c = canvas;
  const W = c.clientWidth || 760, H = 360;
  if (c.width !== W) { c.width = W; c.height = H; }
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#03080a';
  ctx.fillRect(0, 0, W, H);
  const pts = [A, B, { x: tx, z: tz }];
  const minX = Math.min(...pts.map((p) => p.x)) - 300, maxX = Math.max(...pts.map((p) => p.x)) + 300;
  const minZ = Math.min(...pts.map((p) => p.z)) - 300, maxZ = Math.max(...pts.map((p) => p.z)) + 300;
  const sc = Math.min(W / (maxX - minX), H / (maxZ - minZ));
  // convention shared with the hunt map: +x east (right), +z south (down),
  // so north (−z) is up and the picture matches an F3 map
  const ox = (W - (maxX - minX) * sc) / 2 - minX * sc;
  const oz = (H - (maxZ - minZ) * sc) / 2 - minZ * sc;
  const P = (p) => [p.x * sc + ox, p.z * sc + oz];

  const rayLen = Math.hypot(maxX - minX, maxZ - minZ) * 1.5;
  const drawRay = (o, yaw, col, len = rayLen) => {
    const d = yawDir(yaw);
    const [x0, y0] = P(o);
    const [x1, y1] = P({ x: o.x + d.x * len, z: o.z + d.z * len });
    ctx.strokeStyle = col; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
  };
  drawRay(A, yawA, 'rgba(70,227,255,0.85)');
  drawRay(B, yawB, 'rgba(70,227,255,0.55)');

  // ring around A
  if (ringHit.hit) {
    ctx.strokeStyle = 'rgba(168,255,78,0.35)';
    ctx.lineWidth = 1;
    const [ax, ay] = P(A);
    ctx.beginPath(); ctx.arc(ax, ay, distMeas * sc, 0, Math.PI * 2); ctx.stroke();
  }

  const mark = (p, col, label, r = 5, dy = 3) => {
    const [x, y] = P(p);
    ctx.fillStyle = col;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = col;
    ctx.font = '10px ui-monospace, monospace';
    const tx2 = x + 9;
    ctx.fillText(label, Math.min(tx2, W - ctx.measureText(label).width - 4), y + dy);
  };
  mark(A, '#8b9f9a', '', 4);
  mark(B, '#8b9f9a', '', 4);
  mark({ x: tx, z: tz }, '#a8ff4e', '', 6);
  const fixes = [];
  if (Math.abs(rayFix.x) < 1e6) fixes.push({ p: rayFix, col: '#ffb454', label: 'bearing-only fix', r: 4 });
  if (ringFix) fixes.push({ p: ringFix, col: '#ff5470', label: 'bearing+range fix', r: 4 });
  fixes.forEach((f2) => mark(f2.p, f2.col, '', f2.r));

  // ---- label placement: stack to the right, pushed apart to avoid overlap ----
  const labels = [
    { p: A, col: '#8b9f9a', label: 'A observer' },
    { p: B, col: '#8b9f9a', label: 'B observer' },
    { p: { x: tx, z: tz }, col: '#a8ff4e', label: 'TRUE BASE' },
    ...fixes.map((f2) => ({ p: f2.p, col: f2.col, label: f2.label })),
  ];
  ctx.font = '10px ui-monospace, monospace';
  const placed = labels.map((l) => ({ ...l, sx: P(l.p)[0], sy: P(l.p)[1] }));
  placed.sort((a, b) => a.sy - b.sy);
  let lastY = -Infinity;
  placed.forEach((l) => {
    l.ly = Math.max(l.sy + 4, lastY + 13);
    lastY = l.ly;
    if (l.ly > H - 6) l.ly = H - 6;
  });
  placed.forEach((l) => {
    ctx.strokeStyle = l.col.replace(')', ',0.5)').replace('rgb', 'rgba');
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(l.sx + 3, l.sy + 1);
    const lx = Math.min(W - 130, l.sx + 26);
    ctx.lineTo(lx - 3, l.ly - 3);
    ctx.stroke();
    ctx.fillStyle = l.col;
    ctx.fillText(l.label, lx, l.ly);
  });
}

/* ================================================================
   3b · FIELD GUIDE
   ================================================================ */
function renderGuide() {
  const grid = $('#signatureGrid');
  if (!grid) return;
  grid.innerHTML = BASE_SIGNATURES.map((sig, i) => `
    <article class="card span-4">
      <span class="idx">${String(i + 1).padStart(2, '0')} · SIGNATURE</span>
      <h3>${sig.name}</h3>
      <p>${sig.tell}</p>
      <div class="kv-row" style="margin-top:14px"><span>the tell</span><span style="text-align:right;max-width:62%">${sig.look}</span></div>
    </article>`).join('');
}

/* ================================================================
   4 · ID VAULT
   ================================================================ */
const IDS = [
  // blocks that betray bases
  ['minecraft:crafting_table', 'Crafting Table', 'block'],
  ['minecraft:furnace', 'Furnace', 'block'],
  ['minecraft:blast_furnace', 'Blast Furnace', 'block'],
  ['minecraft:smoker', 'Smoker', 'block'],
  ['minecraft:chest', 'Chest', 'block'],
  ['minecraft:trapped_chest', 'Trapped Chest', 'block'],
  ['minecraft:barrel', 'Barrel', 'block'],
  ['minecraft:ender_chest', 'Ender Chest', 'block'],
  ['minecraft:shulker_box', 'Shulker Box', 'block'],
  ['minecraft:anvil', 'Anvil', 'block'],
  ['minecraft:enchanting_table', 'Enchanting Table', 'block'],
  ['minecraft:brewing_stand', 'Brewing Stand', 'block'],
  ['minecraft:beacon', 'Beacon', 'block'],
  ['minecraft:respawn_anchor', 'Respawn Anchor', 'block'],
  ['minecraft:bed', 'Bed (white)', 'block'],
  ['minecraft:red_bed', 'Red Bed', 'block'],
  ['minecraft:observer', 'Observer', 'block'],
  ['minecraft:hopper', 'Hopper', 'block'],
  ['minecraft:piston', 'Piston', 'block'],
  ['minecraft:sticky_piston', 'Sticky Piston', 'block'],
  ['minecraft:nether_portal', 'Nether Portal', 'block'],
  ['minecraft:scaffolding', 'Scaffolding', 'block'],
  ['minecraft:lectern', 'Lectern', 'block'],
  ['minecraft:campfire', 'Campfire', 'block'],
  ['minecraft:soul_campfire', 'Soul Campfire', 'block'],
  ['minecraft:lantern', 'Lantern', 'block'],
  ['minecraft:torch', 'Torch', 'block'],
  ['minecraft:ladder', 'Ladder', 'block'],
  ['minecraft:trapdoor', 'Trapdoor', 'block'],
  ['minecraft:iron_trapdoor', 'Iron Trapdoor', 'block'],
  ['minecraft:tnt', 'TNT', 'block'],
  ['minecraft:redstone_block', 'Block of Redstone', 'block'],
  ['minecraft:note_block', 'Note Block', 'block'],
  ['minecraft:jukebox', 'Jukebox', 'block'],
  ['minecraft:bookshelf', 'Bookshelf', 'block'],
  ['minecraft:cartography_table', 'Cartography Table', 'block'],
  ['minecraft:smithing_table', 'Smithing Table', 'block'],
  ['minecraft:grindstone', 'Grindstone', 'block'],
  ['minecraft:loom', 'Loom', 'block'],
  ['minecraft:composter', 'Composter', 'block'],
  ['minecraft:beehive', 'Beehive', 'block'],
  ['minecraft:flower_pot', 'Flower Pot', 'block'],
  // items
  ['minecraft:ender_eye', 'Ender Eye', 'item'],
  ['minecraft:map', 'Empty Map', 'item'],
  ['minecraft:filled_map', 'Filled Map', 'item'],
  ['minecraft:ender_pearl', 'Ender Pearl', 'item'],
  ['minecraft:firework_rocket', 'Firework Rocket', 'item'],
  ['minecraft:elytra', 'Elytra', 'item'],
  ['minecraft:compass', 'Compass', 'item'],
  ['minecraft:recovery_compass', 'Recovery Compass', 'item'],
  ['minecraft:lodestone', 'Lodestone', 'block'],
  ['minecraft:slime_ball', 'Slimeball', 'item'],
  ['minecraft:spyglass', 'Spyglass', 'item'],
  ['minecraft:white_bed', 'Bed (tag form)', 'item'],
  // entities
  ['minecraft:slime', 'Slime', 'entity'],
  ['minecraft:magma_cube', 'Magma Cube', 'entity'],
  ['minecraft:armor_stand', 'Armour Stand', 'entity'],
  ['minecraft:villager', 'Villager', 'entity'],
  ['minecraft:iron_golem', 'Iron Golem', 'entity'],
  ['minecraft:allay', 'Allay', 'entity'],
  ['minecraft:wolf', 'Wolf', 'entity'],
  ['minecraft:cat', 'Cat', 'entity'],
  ['minecraft:item_frame', 'Item Frame', 'entity'],
  ['minecraft:painting', 'Painting', 'entity'],
  ['minecraft:boat', 'Boat', 'entity'],
  ['minecraft:item', 'Dropped Item', 'entity'],
  ['minecraft:zombie_villager', 'Zombie Villager', 'entity'],
  ['minecraft:eye_of_ender', 'Eye of Ender (entity)', 'entity'],
];

function setupVault() {
  let kind = 'all', q = '';
  const render = () => {
    const list = IDS.filter(([id, name, k]) =>
      (kind === 'all' || k === kind) && (!q || (id + name).toLowerCase().includes(q)));
    $('#kbCount').textContent = `${list.length} IDS`;
    $('#kbGrid').innerHTML = list.length ? list.map(([id, name, k]) => `
      <div class="kb-item" data-id="${id}" role="button" tabindex="0">
        <div class="id">${id}</div>
        <div class="nm"><span>${name}</span><span class="kind">${k}</span></div>
      </div>`).join('') : '<div class="empty-state">No match. Try “chest” or “portal”.</div>';
  };
  $('#kbSearch').addEventListener('input', (e) => { q = e.target.value.toLowerCase(); render(); });
  $$('[data-kb]').forEach((b) => b.addEventListener('click', () => {
    kind = b.dataset.kb;
    $$('[data-kb]').forEach((o) => o.classList.toggle('on', o === b));
    render();
  }));
  $('#kbGrid').addEventListener('click', (e) => {
    const item = e.target.closest('.kb-item');
    if (item) copyText(item.dataset.id, 'Identifier copied');
  });
  render();
}

/* ================================================================
   BOOT
   ================================================================ */
/* Pulse the hotspots, but only while the hunt map is actually on screen
   and the tab is visible. Idle = zero animation cost. */
function startMapLoop() {
  if (window.__mapLoop) return;
  window.__mapLoop = true;
  const tickLoop = () => {
    requestAnimationFrame(tickLoop);
    if (!hunt.posterior) return;
    if (document.hidden) return;
    const box = huntCanvas.getBoundingClientRect();
    if (!box.width) return;
    hunt.tick = performance.now();
    renderHunt();
  };
  requestAnimationFrame(tickLoop);
}

import { setupScanner } from './ui/scanner.js';
import { setupResection } from './ui/resection-ui.js';
import { setupModelPanel } from './ui/model-ui.js';

function setupNav() {
  const burger = $('#navBurger'), drawer = $('#navDrawer');
  if (!burger || !drawer) return;
  const close = () => { drawer.classList.remove('open'); burger.setAttribute('aria-expanded', 'false'); };
  burger.addEventListener('click', () => {
    const open = drawer.classList.toggle('open');
    burger.setAttribute('aria-expanded', String(open));
  });
  drawer.addEventListener('click', (e) => { if (e.target.tagName === 'A') close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
}

function boot() {
  setupNav();
  setupScanner();
  setupResection();
  setupModelPanel();
  setupHuntInputs();
  setupTabs();
  setupSlime();
  setupPitchTool();
  setupRuler();
  setupEyeTool();
  setupVault();
  setupRecon();
  renderGuide();
  setupWorked();
  drawSlime();

  startMapLoop();
  // Entrance animation pass
  requestAnimationFrame(() => {
    renderHunt();
    updateRuler();
    drawEyeScene();
  });

  // Keep slime/map crisp on resize
  let t;
  window.addEventListener('resize', () => {
    clearTimeout(t);
    t = setTimeout(() => { renderHunt(); drawSlime(); drawEyeScene(); drawWorked(); }, 120);
  });
  window.addEventListener('hashchange', () => {
    $$('.nav-links a').forEach((a) => a.classList.toggle('active', a.getAttribute('href') === location.hash));
  });
}

boot();
