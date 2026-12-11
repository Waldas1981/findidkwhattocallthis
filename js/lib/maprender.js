/* ============================================================
   maprender.js — Posterior heatfield + geometry renderer.
   Drawn to a canvas at device pixel ratio. Pure-ish: reads state,
   writes pixels. No framework.
   ============================================================ */

import { yawDir } from './triangulation.js';

const PALETTE = [
  [3, 8, 10], // below floor
  [8, 26, 26],
  [10, 52, 44],
  [22, 96, 62],
  [64, 148, 66],
  [124, 204, 62],
  [190, 255, 90],
  [236, 255, 214],
];

/** Offscreen canvas when available, DOM canvas otherwise. */
function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function colourFor(p, floor) {
  const t = Math.max(0, Math.min(1, (p - floor) / (1 - floor)));
  const x = t * (PALETTE.length - 1);
  const i = Math.min(PALETTE.length - 2, Math.floor(x));
  const f = x - i;
  const a = PALETTE[i], b = PALETTE[i + 1];
  return [
    a[0] + (b[0] - a[0]) * f,
    a[1] + (b[1] - a[1]) * f,
    a[2] + (b[2] - a[2]) * f,
  ];
}

/**
 * @param {HTMLCanvasElement} canvas
 * @param {object} s
 *  - extent (m), sites[], posterior {n, prob, max}
 *  - view {x, z, zoom} (zoom = px per metre, derived)
 *  - hover {x, z} | null, selectedSite | null
 *  - showGrid, showLinks, showSightRays, animateHeat
 *  - tick (ms) for animation
 *  - hotspots: [{x,z,p}]
 */
export function drawMap(canvas, s) {
  const cssW = canvas.clientWidth || 900;
  const scale = 1; // heatfield owns the pixel work; we draw vector at CSS scale
  const W = Math.round(cssW);
  const H = Math.round(cssW * 0.72);
  const dpr = 1;
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }

  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#03080a';
  ctx.fillRect(0, 0, W, H);

  const { extent, view, posterior } = s;
  // metres → px
  const pxPerM = Math.min(W, H) / (2 * extent / view.zoom);
  const cx = W / 2 - view.x * pxPerM;
  const cz = H / 2 - view.z * pxPerM;
  const toPx = (x, z) => [cx + x * pxPerM, cz + z * pxPerM];

  /* ---------------- heatfield ---------------- */
  if (posterior && posterior.prob && s.showHeat !== false) {
    const { n, prob, max } = posterior;
    const off = makeCanvas(n, n);
    off.width = n; off.height = n;
    const octx = off.getContext('2d');
    const img = octx.createImageData(n, n);
    const floor = s.heatFloor ?? 0.02;
    const gain = s.heatGain ?? 1;
    const featherPx = Math.max(2, Math.round(n * 0.05));
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const p = prob[j * n + i] / (max || 1);
        const [r, g, b] = colourFor(Math.pow(p, gain), floor);
        // soft alpha edge so the finite grid square never looks like a wall
        const edge = Math.min(
          Math.min(i, n - 1 - i),
          Math.min(j, n - 1 - j)
        );
        const feather = Math.min(1, edge / featherPx);
        const k = (j * n + i) * 4;
        img.data[k] = r; img.data[k + 1] = g; img.data[k + 2] = b;
        img.data[k + 3] = Math.round(255 * feather);
      }
    }
    octx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(off, cx - extent * pxPerM, cz - extent * pxPerM, 2 * extent * pxPerM, 2 * extent * pxPerM);
  } else {
    ctx.fillStyle = '#03080a';
    ctx.fillRect(0, 0, W, H);
  }

  /* ---------------- grid + axes ---------------- */
  ctx.save();
  if (s.showGrid !== false) {
    ctx.strokeStyle = 'rgba(146,255,87,0.10)';
    ctx.lineWidth = 1;
    const stepM = niceStep(extent / view.zoom / 6);
    const x0 = Math.floor((view.x - W / 2 / pxPerM) / stepM) * stepM;
    const x1 = view.x + W / 2 / pxPerM;
    const z0 = Math.floor((view.z - H / 2 / pxPerM) / stepM) * stepM;
    const z1 = view.z + H / 2 / pxPerM;
    ctx.beginPath();
    for (let x = x0; x <= x1; x += stepM) { const [px] = toPx(x, 0); ctx.moveTo(px, 0); ctx.lineTo(px, H); }
    for (let z = z0; z <= z1; z += stepM) { const [, pz] = toPx(0, z); ctx.moveTo(0, pz); ctx.lineTo(W, pz); }
    ctx.stroke();

    // coordinate labels
    ctx.fillStyle = 'rgba(139,160,151,0.55)';
    ctx.font = '9px ui-monospace, Menlo, monospace';
    const labelStep = stepM * Math.max(1, Math.round(90 / (stepM * pxPerM)));
    for (let x = x0; x <= x1; x += labelStep) {
      const [px] = toPx(x, 0);
      if (px > 30 && px < W - 30) ctx.fillText(String(Math.round(x)), px + 3, H - 6);
    }
  }
  ctx.restore();

  /* ---------------- ring / ray geometry ---------------- */
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (const site of s.sites) {
    const [ox, oz] = toPx(site.x, site.z);
    const isSel = s.selectedSite === site.id;
    const age = s.sites.indexOf(site) / Math.max(1, s.sites.length);
    const alpha = 0.55 + 0.4 * age;
    if (site.family !== 'ray' && site.d > 0) {
      const [px] = [toPx(site.x + site.d, site.z)];
      // ring drawn in world units so zoom works
      const rPx = (site.d - site.tol) * pxPerM;
      const rPx2 = (site.d + site.tol) * pxPerM;
      ctx.beginPath();
      ctx.arc(ox, oz, rPx2, 0, Math.PI * 2);
      ctx.arc(ox, oz, Math.max(0, rPx), 0, Math.PI * 2, true);
      ctx.fillStyle = isSel ? 'rgba(168,255,78,0.18)' : 'rgba(168,255,78,0.09)';
      ctx.fill();
      ctx.strokeStyle = isSel ? 'rgba(190,255,110,0.95)' : `rgba(168,255,78,${alpha * 0.8})`;
      ctx.lineWidth = isSel ? 1.8 : 1.1;
      ctx.beginPath(); ctx.arc(ox, oz, rPx2, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.arc(ox, oz, Math.max(0, rPx), 0, Math.PI * 2); ctx.stroke();
    }
    if (site.family !== 'ring') {
      const dir = yawDir(site.yaw);
      const lenPx = (site.maxRange || 3000) * pxPerM;
      const nx = -dir.z, nz = dir.x; // perpendicular
      const spreadPx = Math.tan((site.sigma * Math.PI) / 180) * lenPx;
      ctx.beginPath();
      ctx.moveTo(ox, oz);
      ctx.lineTo(ox + dir.x * lenPx + nx * spreadPx, oz + dir.z * lenPx + nz * spreadPx);
      ctx.lineTo(ox + dir.x * lenPx - nx * spreadPx, oz + dir.z * lenPx - nz * spreadPx);
      ctx.closePath();
      ctx.fillStyle = isSel ? 'rgba(70,227,255,0.22)' : 'rgba(70,227,255,0.10)';
      ctx.fill();
      ctx.strokeStyle = isSel ? 'rgba(120,240,255,1)' : `rgba(70,227,255,${alpha * 0.7})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(ox, oz);
      const coreEnd = Math.min(lenPx, 4000 * pxPerM);
      ctx.lineTo(ox + dir.x * coreEnd, oz + dir.z * coreEnd);
      ctx.stroke();
    }
    // observer marker
    ctx.beginPath();
    ctx.arc(ox, oz, isSel ? 5 : 3.6, 0, Math.PI * 2);
    ctx.fillStyle = isSel ? '#eaffd0' : '#d7ffe6';
    ctx.fill();
    ctx.strokeStyle = 'rgba(168,255,78,0.75)';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(ox, oz, isSel ? 11 : 8, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.restore();

  /* ---------------- spawn crosshair ---------------- */
  const [sx, sz] = toPx(0, 0);
  ctx.save();
  ctx.strokeStyle = 'rgba(255,180,84,0.55)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(sx - 9, sz); ctx.lineTo(sx + 9, sz);
  ctx.moveTo(sx, sz - 9); ctx.lineTo(sx, sz + 9);
  ctx.stroke();
  ctx.fillStyle = 'rgba(255,180,84,0.85)';
  ctx.font = '9px ui-monospace, Menlo, monospace';
  ctx.fillText('SPAWN 0,0', sx + 13, sz + 3);
  ctx.restore();

  /* ---------------- hotspots ---------------- */
  if (s.hotspots) {
    ctx.save();
    s.hotspots.forEach((h, idx) => {
      const [px, pz] = toPx(h.x, h.z);
      const t = Math.max(0, Math.min(1, (h.p || 0) / (posterior?.max || 1)));
      const r = 7 + 5 * t;
      const pulse = 0.55 + 0.45 * Math.sin((s.tick || 0) / 380 + idx);
      ctx.beginPath();
      ctx.arc(px, pz, r + 7 * pulse, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(236,255,214,${0.25 + 0.45 * pulse})`;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(px, pz, r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(236,255,214,0.9)';
      ctx.fill();
      ctx.fillStyle = '#04070a';
      ctx.font = 'bold 8px ui-monospace, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(String(idx + 1), px, pz + 3);
      ctx.textAlign = 'left';
    });
    ctx.restore();
  }

  /* ---------------- hover crosshair ---------------- */
  if (s.hover) {
    const [px, pz] = toPx(s.hover.x, s.hover.z);
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.5)';
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(px, 0); ctx.lineTo(px, H);
    ctx.moveTo(0, pz); ctx.lineTo(W, pz);
    ctx.stroke();
    ctx.restore();
  }

  /* ---------------- scale bar ---------------- */
  ctx.save();
  const niceM = niceStep((W / pxPerM) / 4);
  const barPx = niceM * pxPerM;
  ctx.strokeStyle = 'rgba(232,242,234,0.75)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(W - 24 - barPx, H - 26);
  ctx.lineTo(W - 24, H - 26);
  ctx.moveTo(W - 24 - barPx, H - 30); ctx.lineTo(W - 24 - barPx, H - 22);
  ctx.moveTo(W - 24, H - 30); ctx.lineTo(W - 24, H - 22);
  ctx.stroke();
  ctx.fillStyle = 'rgba(232,242,234,0.85)';
  ctx.font = '9.5px ui-monospace, Menlo, monospace';
  ctx.textAlign = 'right';
  ctx.fillText(formatM(niceM), W - 24, H - 33);
  ctx.textAlign = 'left';
  ctx.restore();

  return { W, H, pxPerM, toPx };
}

function niceStep(target) {
  const pow = Math.pow(10, Math.floor(Math.log10(Math.max(1, target))));
  const f = target / pow;
  const m = f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10;
  return m * pow;
}

export function formatM(v) {
  if (!isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1000) return (v / 1000).toFixed(a >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k';
  return String(Math.round(v));
}
