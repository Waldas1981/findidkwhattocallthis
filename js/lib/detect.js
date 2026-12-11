/* ============================================================
   detect.js — Base-detection heuristics from gathered intel.
   Turns raw observations into a Bayesian evidence package plus an
   honest risk assessment. Pure functions.
   ============================================================ */

/** Suspicious blocks that leak a hidden base (weight = how telling). */
export const SUSPICIOUS_BLOCKS = [
  { id: 'minecraft:crafting_table', w: 45, why: 'crafting table seen in the wild' },
  { id: 'minecraft:furnace', w: 50, why: 'furnace — smelting happens at bases' },
  { id: 'minecraft:chest', w: 55, why: 'chest — storage or a stash' },
  { id: 'minecraft:barrel', w: 55, why: 'barrel — camo-friendly storage' },
  { id: 'minecraft:ender_chest', w: 80, why: 'ender chest — deliberate stash point' },
  { id: 'minecraft:shulker_box', w: 85, why: 'shulker box — late-game haul' },
  { id: 'minecraft:torch', w: 30, why: 'torch trail or lighting' },
  { id: 'minecraft:lantern', w: 40, why: 'lantern — intentional decoration' },
  { id: 'minecraft:anvil', w: 55, why: 'anvil — gear repair base' },
  { id: 'minecraft:enchanting_table', w: 75, why: 'enchanting table — a real base' },
  { id: 'minecraft:brewing_stand', w: 70, why: 'brewing stand — potion setup' },
  { id: 'minecraft:ender_eye', w: 90, why: 'restocked end portal frame = active player' },
  { id: 'minecraft:respawn_anchor', w: 90, why: 'respawn anchor — nether checkpoint' },
  { id: 'minecraft:bed', w: 65, why: 'bed — spawn point set here' },
  { id: 'minecraft:red_bed', w: 65, why: 'bed — spawn point set here' },
  { id: 'minecraft:beacon', w: 95, why: 'beacon — major settlement' },
  { id: 'minecraft:bell', w: 45, why: 'bell — village structure (or stolen)' },
  { id: 'minecraft:observer', w: 50, why: 'observer — redstone farm nearby' },
  { id: 'minecraft:piston', w: 40, why: 'piston — machine component' },
  { id: 'minecraft:hopper', w: 55, why: 'hopper — automated storage/farm' },
  { id: 'minecraft:nether_portal', w: 85, why: 'portal frame — nether corridor endpoint' },
  { id: 'minecraft:scaffolding', w: 35, why: 'scaffolding — active construction' },
  { id: 'minecraft:lectern', w: 45, why: 'lectern — trading hall' },
  { id: 'minecraft:campfire', w: 35, why: 'campfire — smoke column rises 10+ blocks' },
];

/** Entities that betray a player nearby. */
export const SUSPICIOUS_ENTITIES = [
  { id: 'minecraft:armor_stand', w: 70, why: 'armour stand — gear display' },
  { id: 'minecraft:villager', w: 60, why: 'captive villagers — trading hall' },
  { id: 'minecraft:iron_golem', w: 55, why: 'iron golem — farm guard' },
  { id: 'minecraft:allay', w: 45, why: 'allay — player-owned' },
  { id: 'minecraft:wolf', w: 50, why: 'tamed wolf — companion' },
  { id: 'minecraft:cat', w: 50, why: 'tamed cat — companion' },
  { id: 'minecraft:item', w: 30, why: 'dropped items — recent activity' },
  { id: 'minecraft:boat', w: 30, why: 'boat decayed in place — travel line' },
  { id: 'minecraft:item_frame', w: 40, why: 'item frame — decoration' },
  { id: 'minecraft:painting', w: 40, why: 'painting — decoration' },
  { id: 'minecraft:zombie_villager', w: 35, why: 'zombie villager — cure project' },
  { id: 'minecraft:firework_rocket', w: 35, why: 'firework — elytra logistics' },
];

/**
 * Score a single run / intel report.
 * @param {object} run
 *  blocks: string[]            suspicious block ids seen
 *  entities: string[]          entity ids seen
 *  openCaveSystem: boolean
 *  litByPlayer: boolean
 *  torchTrail: boolean
 *  surfaceHints: boolean       farm/path/crafting table on surface
 *  freshDurability: boolean    tools/blocks with recent look
 */
export function analyseRun(run) {
  const findings = [];
  let score = 0;
  const seen = new Set(run.blocks || []);
  for (const b of SUSPICIOUS_BLOCKS) if (seen.has(b.id)) { score += b.w; findings.push(b.why); }
  const seenE = new Set(run.entities || []);
  for (const e of SUSPICIOUS_ENTITIES) if (seenE.has(e.id)) { score += e.w; findings.push(e.why); }

  if (run.openCaveSystem) { score += 15; findings.push('cave system reachable without mining — farms get built at cave mouths'); }
  if (run.litByPlayer) { score += 40; findings.push('player-placed light (not lava/glow lichen) — someone was here'); }
  if (run.torchTrail) { score += 30; findings.push('torch trail — route markers toward a base or strip mine'); }
  if (run.surfaceHints) { score += 25; findings.push('surface farm/path hints — overworld base likely nearby'); }
  if (run.freshDurability) { score += 10; findings.push('recent-looking blocks — activity is current, not pre-1.13'); }

  score = Math.min(100, score);
  const risk = score >= 70 ? 'CONFIRMED-ISH' : score >= 45 ? 'STRONG' : score >= 20 ? 'POSSIBLE' : 'LEAN NOISE';
  return { score, risk, findings };
}

/** Convert a detection risk score into a recommended prior + measurement plan. */
export function evidencePackage(score) {
  if (score >= 70) {
    return { prior: { density: 0.7, spread: 5000 }, note: 'Treat this as a live site: measure a precise bearing from two map points.' };
  }
  if (score >= 45) {
    return { prior: { density: 0.45, spread: 3000 }, note: 'Take one distance measurement (f3 + /spawnpoint distance) to pin the ring.' };
  }
  if (score >= 20) {
    return { prior: { density: 0.3, spread: 2000 }, note: 'Worth a sweep: log the bearing and sweep the arc at 150–250 m offsets.' };
  }
  return { prior: { density: 0.15, spread: 1500 }, note: 'Noise-dominant: log it as low weight and keep hunting elsewhere.' };
}

/** Visibility reasoning for a screenshot / in-world observation. */
export function sightingQuality({ weather, timeOfDay, obstruction }) {
  let sigma = 3; // degrees, nominal
  const notes = [];
  if (weather === 'rain') { sigma += 2; notes.push('rain shortens render distance'); }
  if (weather === 'fog') { sigma += 4; notes.push('fog: shape confusion'); }
  if (timeOfDay === 'night') { sigma += 1; notes.push('night sighting — light sources carry farther than shapes'); }
  if (obstruction === 'trees') { sigma += 2; notes.push('tree cover blocks base silhouettes'); }
  if (obstruction === 'terrain') { sigma += 3; notes.push('hills hide ground-level bases'); }
  return { sigma, notes };
}

/** Common base signatures (what to look for) — field guide content. */
export const BASE_SIGNATURES = [
  { name: 'The 1×1 hole', tell: 'Single covered shaft near terrain features, often with water-bucket access.', look: 'A suspiciously flat block in a slope; check for ladders with F3+B hitboxes.' },
  { name: 'Mineshaft conversions', tell: 'Abandoned-mineshaft branches walled off with planks/cobble near entrances.', look: 'Cobble walls that are too tidy for the structure; rails ending abruptly.' },
  { name: 'Cave-mouth walls', tell: 'Cave entrance sealed with deepslate/cobbled variations; lava lake glow behind cracks.', look: 'Mismatched stone tones; light leaking through corners.' },
  { name: 'Ocean-floor trapdoors', tell: 'Trapdoors on a kelp/water column for hidden underwater entry.', look: 'Straight kelp lines, air pockets, or a lone soul lantern.' },
  { name: 'Sky bridge stubs', tell: 'Stairs/pillars heading upward then stopping — alt access to a sky base.', look: 'Broken glass/leaves platform edges; missing ladder segments.' },
  { name: 'Ravine terraces', tell: 'Bases built into ravine walls with bridges and glass lips.', look: 'Lantern chains, flower pots and bees floating in odd places.' },
  { name: 'Lava-castle cliff', tell: 'Base behind lava curtain; nether portals hidden in bubbles.', look: 'Lava texture mismatches (staircase flows) and obsidian corners.' },
  { name: 'Nether roof paths', tell: 'Highway of ez/bridge, portals at 1/8 coordinates; overworld base at ×8.', look: 'Cobble highways with torches at odd spacing; item frame maps.' },
];
