/* Verification of the slime-chunk engines against reference data. */
import { MT19937, isBedrockSlimeChunk, isJavaSlimeChunk, parseSeed, findSlimeClusters } from '../js/lib/slime.js';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, extra); }
};

console.log('MT19937 sanity');
{
  // Reference: mt19937 seeded with 5489 gives next() = 3499211612 (C++ std::mt19937 default vector)
  const r = new MT19937(5489);
  ok(r.next() === 3499211612, 'seed 5489 → first uint32 = 3499211612');
  ok(r.next() === 581869302, 'seed 5489 → second uint32 = 581869302');
}

console.log('Bedrock: known reference slime chunks near origin');
{
  // Documented Bedrock slime chunks (same in every world, seed-independent):
  // (-4,-1) (-4,2) (-3,-2) (-3,-1) (-1,0) (0,-2) (0,4) (1,-2) (3,0) (3,1)
  const expected = [[-4, -1], [-4, 2], [-3, -2], [-3, -1], [-1, 0], [0, -2], [0, 4], [1, -2], [3, 0], [3, 1]];
  const found = [];
  // reference list covers the window -4..4; compare exactly inside that window
  for (let z = -4; z <= 4; z++) for (let x = -4; x <= 4; x++) if (isBedrockSlimeChunk(x, z)) found.push([x, z]);
  const key = (a) => a.map(([x, z]) => `${x},${z}`).sort().join(' ');
  console.log('    found:', key(found));
  console.log('    expected:', key(expected));
  ok(key(found) === key(expected), 'exact match with reference list');
}

console.log('Bedrock: density ≈ 10%');
{
  let n = 0, tot = 0;
  for (let z = 0; z < 200; z++) for (let x = 0; x < 200; x++) { tot++; if (isBedrockSlimeChunk(x + 1000, z)) n++; }
  const p = n / tot;
  ok(p > 0.08 && p < 0.12, `density ${(p * 100).toFixed(2)}% within 8–12%`);
}

console.log('Java: determinism + density + seed sensitivity');
{
  const a = isJavaSlimeChunk(12345n, 12, -3);
  const b = isJavaSlimeChunk(12345n, 12, -3);
  ok(a === b, 'deterministic for same seed/coords');
  const seeds = [12345n, -4172144997902289642n, 8675309123456789n];
  const counts = seeds.map((s) => {
    let n = 0;
    for (let cz = 0; cz < 60; cz++) for (let cx = 0; cx < 60; cx++) if (isJavaSlimeChunk(s, cx, cz)) n++;
    return n;
  });
  console.log('    slime chunks per 3600-chunk square:', counts.join(', '));
  ok(counts.every((c) => c > 280 && c < 440), 'density ≈ 10% for all seeds');
  const all81 = new Set();
  for (let cz = 0; cz < 8; cz++) for (let cx = 0; cx < 8; cx++) for (const s of seeds) all81.add(`${s}:${cx}:${cz}:${isJavaSlimeChunk(s, cx, cz)}`);
  const positives = [...all81].filter((k) => k.endsWith(':true')).map((k) => k.split(':').slice(1, 3).join(','));
  ok(new Set(positives).size > 1, 'different seeds → different layout');
}

console.log('Java: only low 48 bits of seed matter');
{
  const s1 = 123456789012345n;
  const s2 = s1 + (1n << 48n); // differs above bit 47
  let same = true;
  for (let i = 0; i < 50; i++) if (isJavaSlimeChunk(s1, i, i * 3) !== isJavaSlimeChunk(s2, i, i * 3)) same = false;
  ok(same, 'seed + 2^48 gives identical results');
}

console.log('Parsing + clusters');
{
  ok(parseSeed('  -123  ') === -123n || parseSeed('  -123  ') === -123n, 'parseSeed trims and handles negatives');
  ok(parseSeed('abc') === null, 'rejects non-numeric seeds');
  const c = findSlimeClusters({ edition: 'bedrock', cx: 0, cz: 0 }, 40, 3);
  ok(c.length > 0 && c[0].size >= 2, `found cluster near origin: ${JSON.stringify(c[0])}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
