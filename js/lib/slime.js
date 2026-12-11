/* ============================================================
   slime.js — Slime-chunk engines (Java & Bedrock)
   Pure functions, no DOM. Node-testable via tests/slime.test.mjs

   Java:    seed-dependent, java.util.Random (48-bit LCG).
            Formula from the Minecraft Wiki "Slime" article.
   Bedrock: seed-independent. Mersenne Twister (mt19937) seeded with
            (chunkX * 0x1f1f1f1f) ^ chunkZ; slime if next()%10===0.
            Cross-checked against documented reference chunk lists.
   ============================================================ */

/* ---------- Mersenne Twister MT19937 (standard, 32-bit init) ---------- */
export class MT19937 {
  constructor(seed) {
    this.mt = new Uint32Array(624);
    this.i = 624;
    this.mt[0] = seed >>> 0;
    for (let i = 1; i < 624; i++) {
      const prev = this.mt[i - 1];
      this.mt[i] = (Math.imul(1812433253, prev ^ (prev >>> 30)) + i) >>> 0;
    }
  }
  twist() {
    const mt = this.mt;
    for (let i = 0; i < 624; i++) {
      const y = (mt[i] & 0x80000000) | (mt[(i + 1) % 624] & 0x7fffffff);
      mt[i] = mt[(i + 397) % 624] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
    }
    this.i = 0;
  }
  /** @returns {number} unsigned 32-bit */
  next() {
    if (this.i >= 624) this.twist();
    let y = this.mt[this.i++];
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }
}

/* ---------------------------- Bedrock ---------------------------- */
/** @param {number} cx chunk X @param {number} cz chunk Z */
export function isBedrockSlimeChunk(cx, cz) {
  const seed = (Math.imul(cx | 0, 0x1f1f1f1f) ^ (cz | 0)) >>> 0;
  const rng = new MT19937(seed);
  return rng.next() % 10 === 0;
}

/* ----------------------------- Java ------------------------------ */
const MASK48 = (1n << 48n) - 1n;
const MULT = 0x5deece66dn;

class JavaRandomBig {
  constructor(seedBig) {
    this.seed = (BigInt.asUintN(64, seedBig) ^ MULT) & MASK48;
  }
  nextBits(bits) {
    this.seed = (this.seed * MULT + 0xbn) & MASK48;
    return Number(this.seed >> BigInt(48 - bits));
  }
  nextInt(bound) {
    if ((bound & -bound) === bound) {
      return Number((BigInt(bound) * BigInt(this.nextBits(31))) >> 31n);
    }
    let bits, val;
    do {
      bits = this.nextBits(31);
      val = bits % bound;
    } while (bits - val + (bound - 1) > 0x7fffffff);
    return val;
  }
}

/**
 * Java slime chunk test. Matches the wiki's reference code:
 *   Random rnd = new Random(
 *     (seed + (int)(x*x*0x4c1906) + (int)(x*0x5ac0db)
 *           + (int)(z*z)*0x4307a7L + (int)(z*0x5f24f)) ^ 0x3ad8025fL);
 *   return rnd.nextInt(10) == 0;
 * Only the low 48 bits of the world seed affect the result.
 * @param {bigint} worldSeed  @param {number} cx @param {number} cz
 */
export function isJavaSlimeChunk(worldSeed, cx, cz) {
  const x = cx | 0, z = cz | 0;
  const a = Math.imul(Math.imul(x, x), 0x4c1906);
  const b = Math.imul(x, 0x5ac0db);
  const c = BigInt(Math.imul(z, z)) * 0x4307a7n; // (int)(z*z) promoted to long
  const d = Math.imul(z, 0x5f24f);
  let s = BigInt.asIntN(64, BigInt(worldSeed));
  s = BigInt.asIntN(64, s + BigInt(a) + BigInt(b) + c + BigInt(d));
  const mixed = BigInt.asIntN(64, s ^ 0x3ad8025fn);
  return new JavaRandomBig(mixed).nextInt(10) === 0;
}

/** Parse a seed string like "12345" or "-4172144997902289642". */
export function parseSeed(str) {
  const t = String(str).trim();
  if (!t) return null;
  if (!/^-?\d+$/.test(t)) return null;
  return BigInt(t);
}

/* ------------------------- region scanning ------------------------ */
/**
 * List slime chunks inside a chunk-rectangle (inclusive).
 * @param {{edition:'java'|'bedrock', seed?:bigint, cx0:number, cz0:number, cx1:number, cz1:number}} o
 * @returns {Array<[number,number]>}
 */
export function scanSlimeChunks(o) {
  const out = [];
  const x0 = Math.min(o.cx0, o.cx1), x1 = Math.max(o.cx0, o.cx1);
  const z0 = Math.min(o.cz0, o.cz1), z1 = Math.max(o.cz0, o.cz1);
  const cap = 20000; // hard safety cap — keep the UI responsive
  if ((x1 - x0 + 1) * (z1 - z0 + 1) > cap) return out;
  for (let cz = z0; cz <= z1; cz++) {
    for (let cx = x0; cx <= x1; cx++) {
      const hit = o.edition === 'bedrock'
        ? isBedrockSlimeChunk(cx, cz)
        : isJavaSlimeChunk(o.seed ?? 0n, cx, cz);
      if (hit) out.push([cx, cz]);
    }
  }
  return out;
}

/**
 * Find the best slime clusters (2×2+ touching chunks) near a point.
 * @returns {Array<{cx:number, cz:number, size:number}>} top clusters by size
 */
export function findSlimeClusters(o, radiusChunks = 48, limit = 4) {
  const hit = new Set();
  scanSlimeChunks({ ...o, cx0: o.cx - radiusChunks, cx1: o.cx + radiusChunks, cz0: o.cz - radiusChunks, cz1: o.cz + radiusChunks })
    .forEach(([x, z]) => hit.add(x + ',' + z));
  const seen = new Set();
  const clusters = [];
  for (const key of hit) {
    if (seen.has(key)) continue;
    // BFS flood fill over touching chunks (4-neighbourhood)
    const queue = [key];
    seen.add(key);
    let cx = 0, cz = 0, n = 0;
    while (queue.length) {
      const [x, z] = queue.pop().split(',').map(Number);
      cx += x; cz += z; n++;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const k2 = (x + dx) + ',' + (z + dz);
        if (hit.has(k2) && !seen.has(k2)) { seen.add(k2); queue.push(k2); }
      }
    }
    clusters.push({ cx: Math.round(cx / n), cz: Math.round(cz / n), size: n });
  }
  return clusters.sort((a, b) => b.size - a.size).slice(0, limit);
}
