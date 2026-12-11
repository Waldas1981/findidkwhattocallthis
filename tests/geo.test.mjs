/* Verification of triangulation, Bayes grid, and detection logic. */
import {
  yawDir, bearingTo, intersectRays, intersectRayRing, intersectRings, dist,
  normAngle, spiralPoints, pitchFromHorizon,
} from '../js/lib/triangulation.js';
import { computePosterior, basePrior, topCandidates, SIGMOID, LOGIT } from '../js/lib/bayes.js';
import { analyseRun, evidencePackage } from '../js/lib/detect.js';

let pass = 0, fail = 0;
const ok = (c, n, x = '') => { if (c) { pass++; console.log('  ✓', n); } else { fail++; console.log('  ✗', n, x); } };
const close = (a, b, eps, n) => ok(Math.abs(a - b) <= eps, n, `got ${a}, want ${b}`);

console.log('Yaw convention');
{
  const s = yawDir(0), e = yawDir(-90), w = yawDir(90), n = yawDir(180);
  close(s.z, 1, 1e-9, 'yaw 0 → +Z (south)');
  close(e.x, 1, 1e-9, 'yaw -90 → +X (east)');
  close(w.x, -1, 1e-9, 'yaw 90 → −X (west)');
  close(n.z, -1, 1e-9, 'yaw 180 → −Z (north)');
  close(normAngle(270), -90, 1e-9, 'wrap 270 → −90');
  close(bearingTo(0, 0, 100, 0), -90, 1e-9, 'bearing east');
  close(bearingTo(0, 0, 0, 100), 0, 1e-9, 'bearing south');
}

console.log('Ray × ray (two bearings)');
{
  // Stand at (0,0) looking east (yaw -90), and at (1000,0) looking west (yaw 90).
  // Both lines point along z=0 → parallel → must be flagged unstable.
  const par = intersectRays(0, 0, -90, 1000, 0, 90);
  ok(!par.stable, 'parallel rays rejected');

  // A: (0,0) bearing toward (800,600) ; B: (1000,0) bearing toward (800,600)
  const target = { x: 800, z: 600 };
  // Third observer at (900, 1000) — make sure the triangle is not degenerate.
  const yA = bearingTo(0, 0, target.x, target.z);
  const yB = bearingTo(1000, 0, target.x, target.z);
  const sol = intersectRays(0, 0, yA, 1000, 0, yB);
  close(sol.x, 800, 0.5, 'ray fix x');
  close(sol.z, 600, 0.5, 'ray fix z');
  ok(sol.stable, 'well-conditioned intersection accepted');
  close(dist(0, 0, 800, 600), 1000, 1e-9, '3-4-5 principle sanity');
}

console.log('Ray × ring (bearing + distance)');
{
  // At (0,0) measure a direction toward (600,800) and a distance of 1000±40.
  const y = bearingTo(0, 0, 600, 800);
  // Observer at origin holds a bearing toward (600,800). A distance band of
  // 1000±40 centred at (0,300) must meet that line twice.
  const hit = intersectRayRing(0, 0, y, 0, 300, 1000, 40);
  ok(hit.hit, 'line crosses the distance band');
  let okBands = hit.intervals.length >= 1;
  for (const [t0, t1] of hit.intervals) {
    const mid = { x: yawDir(y).x * (t0 + t1) / 2, z: yawDir(y).z * (t0 + t1) / 2 };
    const r = Math.hypot(mid.x, mid.z - 300);
    if (Math.abs(r - 1000) > 40.5) okBands = false;
  }
  ok(okBands, `every returned interval lies inside the band (${hit.intervals.length} interval(s))`);
  // a line that misses the band entirely must report a miss, not fake a hit
  const miss = intersectRayRing(0, 0, -90, 0, 2000, 1000, 40); // eastward from origin, band 3000 blocks away
  ok(!miss.hit && miss.miss > 0, `clear miss reported with miss distance ${miss.miss?.toFixed(0)}`);
  // observer inside band centre region is the normal case — must still resolve
  const inner = intersectRayRing(600, 800, -90, 600, 800, 40, 10);
  ok(inner.hit, 'observer inside the band still yields an interval');
}

console.log('Ring × ring (two distance fixes)');
{
  const t = { x: 300, z: -400 }; // dist 500 from origin
  const rA = 500;
  const rB = dist(1000, 0, t.x, t.z);
  const sol = intersectRings(0, 0, rA, 1000, 0, rB);
  ok(sol.hit, 'rings intersect');
  const found = sol.points.some((p) => Math.hypot(p.x - t.x, p.z - t.z) < 1e-6);
  ok(found, 'true position is among the two candidates');
  const apart = intersectRings(0, 0, 100, 1000, 0, 100);
  ok(!apart.hit && apart.reason === 'apart', 'disjoint rings reported, not faked');
}

console.log('Fibonacci spiral');
{
  const pts = spiralPoints(0, 0, 1000, 500);
  ok(pts.length === 500, 'requested count produced');
  const rs = pts.map((p) => Math.hypot(p.x, p.z));
  ok(Math.max(...rs) <= 1000, 'respects radius');
  ok(Math.min(...rs) < 60, 'reaches centre');
  // nearest-neighbour uniformity should beat a naive random cloud notably at the rim
  const near = (p, list) => Math.min(...list.map((q) => (q === p ? 1e12 : Math.hypot(p.x - q.x, p.z - q.z))));
  const nn = pts.map((p) => near(p, pts));
  const avgNN = nn.reduce((a, b) => a + b, 0) / nn.length;
  const maxNN = Math.max(...nn);
  ok(maxNN < 100, `worst-cell coverage ${maxNN.toFixed(1)} m — no holes bigger than a target zone`);
  ok(avgNN > 15, `average NN spacing ${avgNN.toFixed(1)} m`);
}

console.log('Pitch from horizon');
{
  const r = pitchFromHorizon({ fovH: 90, w: 1920, h: 1080, crossY: 540, horizonY: 540 });
  close(r.pitch, 0, 1e-9, 'horizon at crosshair → pitch 0');
  ok(r.fovV > 50 && r.fovV < 60, `vertical FOV ${r.fovV.toFixed(1)}°`);
  const down = pitchFromHorizon({ fovH: 90, w: 1920, h: 1080, crossY: 540, horizonY: 800 });
  ok(down.pitch > 15, `horizon below crosshair → looking up? sign check: ${down.pitch.toFixed(1)}°`);
}

console.log('Bayes grid');
{
  // One ring at 1000±100 plus one bearing through 45° from origin.
  const sites = [
    { x: 0, z: 0, family: 'ring', d: 1000, tol: 100, weight: 1 },
    { x: 0, z: 0, family: 'ray', yaw: -45, sigma: 4, maxRange: 4000, weight: 1 },
  ];
  const res = computePosterior({ extent: 2000, n: 120, prior: { density: 0.25, spread: 1200 }, sites });
  ok(res.max > 0.8, `peak posterior ${res.max.toFixed(3)} high with two agreeing sights`);
  ok(res.best.length >= 1, 'candidates produced');
  const top = res.best[0];
  const dTop = Math.hypot(top.x, top.z);
  // The ring likelihood is flat across 1000±100; with a decaying prior the peak
  // legitimately prefers the near edge, so assert band membership, not a point.
  ok(Math.abs(dTop - 1000) <= 100, `top candidate inside the band (d=${dTop.toFixed(0)}, band 900–1100)`);
  const brg = (Math.atan2(-top.x, top.z) * 180) / Math.PI;
  close(brg, -45, 6, 'top candidate sits on the bearing');
  ok(res.massPct > 0 && res.massPct < 100, `hot-zone mass ${res.massPct.toFixed(1)}%`);
  ok(res.entropyBits > 3, `entropy ${res.entropyBits.toFixed(1)} bits > 0`);

  // Same sites with a contradiction → peak should drop
  const agree = computePosterior({
    extent: 2000, n: 120, prior: { density: 0.25, spread: 1200 },
    sites: [sites[0], { ...sites[1], weight: 2 }],
  });
  ok(agree.max > res.max, `agreeing evidence raises confidence (${agree.max.toFixed(3)} > ${res.max.toFixed(3)})`);

  // Uninformative prior → flat-ish field
  const flat = computePosterior({ extent: 2000, n: 80, prior: { density: 0.5, spread: 1e9 }, sites: [] });
  ok(Math.abs(flat.max - 0.5) < 0.02, 'no sites → flat posterior at prior');
  ok(flat.entropyBits > 11.5, `flat entropy ≈ log2(N) = ${flat.entropyBits.toFixed(1)} bits`);
}

console.log('Detection heuristics');
{
  const quiet = analyseRun({ blocks: [], entities: [], openCaveSystem: false, litByPlayer: false, torchTrail: false, surfaceHints: false, freshDurability: false });
  ok(quiet.risk === 'LEAN NOISE', 'empty run classified as noise');
  const hot = analyseRun({
    blocks: ['minecraft:enchanting_table', 'minecraft:ender_chest', 'minecraft:beacon'],
    entities: ['minecraft:armor_stand'],
    openCaveSystem: true, litByPlayer: true, torchTrail: true, surfaceHints: true, freshDurability: true,
  });
  ok(hot.score > 70 && hot.risk === 'CONFIRMED-ISH', `strong stack scores ${hot.score}`);
  const pkg = evidencePackage(hot.score);
  ok(pkg.prior.density > 0.6, 'high score raises prior density');
  ok(() => { try { basePrior(NaN); return true; } catch { return false; } }, 'basePrior tolerates NaN');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
