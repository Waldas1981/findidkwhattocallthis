# BASEHUNT ⛏⌖

**Drop a Minecraft screenshot. Get the coordinates — or an honest reason why not.**

Triangulate bearings, intersect distance rings, hunt Bedrock slime chunks with a bit-exact
Mersenne Twister, and measure screenshots with perspective geometry. Everything runs
client-side — no accounts, no uploads, no tracking, no telemetry.

> ⚠️ **Use it responsibly.** These tools are for finding *your own* lost bases and playing
> with friends who are up for it. Using them to grief strangers, dox players, or bypass a
> server's rules is harassment. The maths is neutral; you don't have to be.

---

## What it does

### 0 · Image scanner — the opening screen

Drop any Minecraft screenshot straight into the hero (or press **Load a test overlay**)
and a full analysis pipeline runs **in the browser**. Nothing is uploaded; the file is read with
`FileReader`, decoded locally, and analysed on a canvas.

**What it can and cannot prove.** This distinction is the whole design:

| Evidence in the image | What the scanner reports | Confidence |
|---|---|---|
| F3 / HUD overlay with XYZ | Exact X, Y, Z + biome, facing, chunk | 90–99% |
| `Chunk:` line only | Chunk known, block within it unknown (±8) | 60% |
| Glyphs but no position | Reports chars seen, no coordinates | 10% |
| Nothing legible | **Refuses** — states no position exists in the image | 0% |

A screenshot without a coordinate overlay **cannot** be converted into a world position. The
world is procedurally infinite and locally self-similar, so countless positions render identical
pixels. A tool that promises a coordinate from a landscape photo is guessing. This one reports
the ceiling honestly and still extracts everything that *is* recoverable:

- **OCR** — a purpose-built engine, no dependencies: 73-glyph 5×7 bitmap font, Otsu
  thresholding, 8-connected component labelling, line grouping by vertical overlap,
  **baseline-relative** glyph rasterisation (so a hyphen is not smeared into a solid block),
  punctuation classified by **position** (a dot on the baseline is a period; one at x-height
  is a colon), colon-dot merging, and diacritic reattachment (an `i` renders as stem + dot and
  the dot must be folded back or `Biome` reads as `Bi.ome`).
- **Geometry** — vertical FOV from the perspective block lattice (adjacent faces give a
  periodic row spacing proportional to distance; fitting `1/k` recovers focal length),
  camera pitch from the horizon row, monocular depth from apparent block size, and an affine
  un-skew that maps an oblique parallelogram back to an axis-aligned square.
- **Seed** — optional. Supply one and the scanner verifies the slime-chunk lattice at the
  recovered position and renders the surrounding 9×9 map. It does **not** claim to locate an
  unknown screenshot from a seed alone; a seed narrows *what* you are looking at, never *where*
  you are.

Recovered coordinates come with a copy-ready `/tp @s x y z` command.

### 0b · Reading a screenshot with no F3 overlay

Most screenshots people actually have are plain gameplay shots. There is
no coordinate line, no chunk dump, no seed. The engine still mines them,
using physics rather than text.

| Signal | What it yields | Module |
|---|---|---|
| Sun or moon position | Exact camera **heading** (with a flagged 180° morning/evening ambiguity) | `js/lib/astro.js` |
| Horizon row | Camera **pitch** — the horizon sits at `H/2 − f·tan(pitch)` | `js/lib/structure.js` |
| Ground-cell foreshortening | **Focal length** and vertical FOV, from `v_k = horizon + f·h_cam/k` | `js/lib/structure.js` |
| Sky luminance and warmth | Time-of-day prior, so the compass can drop the 180° ambiguity | `js/lib/structure.js` |
| Water / vegetation colour | Scene profile, used to weight the prior | `js/lib/structure.js` |
| Two or more known landmarks | **Exact X/Z** by resection, with a conditioning number | `js/lib/resection.js` |
| Three or more landmarks | Least-squares fix with a 95% error ellipse | `js/lib/resection.js` |

**Why the sun gives an exact bearing.** Minecraft renders a perfect
vertical circle through the zenith with no axial tilt, so the sun *always*
rises due east and sets due west — its world azimuth is exactly 90° or
270°, never anything else ([minecraft.wiki](https://minecraft.wiki/w/Sun)).
Project the sun's pixel into camera space with the known focal length and
pitch, compute its apparent elevation, and the heading falls out of a
single right triangle:

```text
tan(bearing − cameraYaw) = x_cam / depth      (x_cam, depth from the camera basis)
```

Measured accuracy on synthetic frames with full ground truth: **1.0° of
heading, 0.0° of sun elevation**, across a spread of poses.

**Why the answer is sometimes two headings, and why that is honest.** A
rising and a setting sun reach the same elevation twice a day, so one
frame genuinely cannot distinguish morning from evening. The engine
returns *both* candidates and says so. Supply the time of day, or let the
warmth estimator pick the basin, and it collapses to one.

**Why a bare landscape still cannot give coordinates.** Heading is one
degree of freedom. Position is two more, and a landscape with no
recognisable landmark constrains neither of them. The engine says this
plainly instead of inventing a number. Add two known landmarks and the
position becomes exactly determined — that is the resection panel.

**Resection conditioning.** Two landmarks fix your position to the
intersection of two rays. That intersection is ill-conditioned when the
rays are nearly parallel, i.e. when you are almost in line with the two
landmarks. The solver reports `1/sin θ` as a condition number:

| Condition | Meaning |
|---|---|
| `< 2` | Excellent — rays nearly perpendicular |
| `< 5` | Good |
| `< 12` | Weak — expect tens of blocks of error |
| `≥ 12` | Unusable — the solver refuses |

### 1 · Search engine (Bayesian probability map)
Every sighting is evidence. Each fact becomes a **likelihood ratio**, summed in
**log-odds** across a 150×150 grid:

```
logit P = logit P_prior(distance from spawn)
        + Σ wᵢ · log LRᵢ(direction, distance)
```

- **Distance ring** — `+2.2` inside `d ± tol`, decaying outside. Records "the base is
  roughly N blocks away".
- **Sighting ray** — circular-Gaussian on the bearing (σ from sight tolerance) × range gate
  (`you can't see 30 km through fog`), `−0.25` floor so off-axis cells are mildly refuted.
- **Contradictions lower the peak** — evidence that doesn't fit makes a cell less likely,
  which is the whole point.
- **Candidates** are 4-connected zones above 30% of peak: each reports the *walk here*
  coordinate (highest-probability cell), its share of total probability mass, and the slop
  radius. Ranked by probability, not mass, so the answer to "where do I walk?" comes first.
- **Next-best measurement** simulates the *perfect* follow-up and reports the expected
  information gain in bits. It says so when the assumption is optimistic.

### 2 · Recon detector
Tick what you found. Clues are weighted by how hard they are to fake or stumble onto —
an enchanting table (75) beats a torch (30), because torches occur naturally. Converts to
a prior-density recommendation you can push straight into the map.

### 3 · Field guide
Eight classic base-hiding patterns (mineshaft conversions, cave-mouth walls, ocean-floor
trapdoors, nether-roof highways…) and the tell for each.

### 4 · Slime lab (verified)
- **Bedrock** — seed-independent. `mt19937((cx·0x1f1f1f1f) ^ cz)() % 10 === 0`.
  Reproduces the documented reference chunk list around spawn **exactly**.
- **Java** — 48-bit LCG mixed with chunk coords, per the wiki's reference implementation.
  Verified: ~10% density across seeds, and `seed + 2⁴⁸` produces identical results.

Click a chunk to copy a `/tp` command. Cluster finder flags 2×2+ touching slime chunks —
those make the good farms.

### 5 · Screenshot intel
- **Horizon → pitch**: `f = H / (2·tan(FOVᵥ/2))`, `pitch = atan(Δy / f)`. Click the horizon;
  the crosshair line stays at image centre.
- **Pixel ruler**: `d = h_real · f / h_px` — similar triangles, no magic.
- **Ender-eye solver**: two throws → ray intersection, with a **conditioning number**
  `|sin θ|` and a red warning when the rays are too parallel to trust.

### 6 · Worked example
Drag the sliders. Real numbers, real formulas, real error propagation — including what
happens when the observers line up with the base and the fix falls apart.

### 7 · ID vault
68 verified vanilla identifiers (`minecraft:…`) used by the detectors. Click to copy.
Nothing invented, no modded guesses.

---

## Running it

It's a static site with ES modules — no build step.

```bash
npm install          # dev tooling only (tests)
npm start            # python3 -m http.server 4173  →  http://localhost:4173
```

Any static host works (GitHub Pages, Netlify, Cloudflare Pages, S3). `vercel.json`
and `netlify.toml` are included; for GitHub Pages just serve the repo root.

**Do not open `index.html` via `file://`** — ES modules require HTTP.

---

## Tests

```bash
npm test          # 260 assertions, no browser needed
npm run test:browser   # 65 more, in jsdom with native canvas
```


```bash
npm test                        # 147 unit tests: slime + geometry + OCR + pipeline + Bayes
node tests/browser.test.mjs     # 50 tests: full app in jsdom + native canvas
```

The browser suite boots the real `js/app.js`, drives the hunt engine, recon detector,
screenshot tools, eye solver and vault, and writes rendered canvases to
`tests/out-*.png` so the output can be inspected. **197 assertions total.**

| Suite | Covers |
|---|---|
| `tests/slime.test.mjs` | MT19937 vectors, Bedrock reference chunks, Java density/48-bit, clusters |
| `tests/geo.test.mjs` | Yaw conventions, ray×ray, ray×ring intervals, ring×ring, spiral, Bayes peak/entropy/contradiction, detectors |
| `tests/ocr.test.mjs` | Font integrity, single-glyph classification, full-line OCR at 3–6 px, punctuation, coordinate parsing, linear algebra, lattice FOV, vanishing points, un-skew |
| `tests/pipeline.test.mjs` | Exact coordinate recovery, glyph-size robustness, no-overlay honesty, chunk-only cap, seed stage, region proposals, geometry refusal, performance |
| `tests/browser.test.mjs` | Boot, map render, candidates, recon, worked example, slime UI, pitch, eye fix, vault, clipboard, **scanner drop→verdict incl. blank-image honesty** |

### Verified, not assumed

- Bedrock slime pattern matches the reference list `(-4,-1) (-4,2) (-3,-2) (-3,-1) (-1,0) (0,-2) (0,4) (1,-2) (3,0) (3,1)` **exactly**.
- MT19937 seeded 5489 → `3499211612, 581869302` (canonical vectors).
- Two-bearing fix reconstructs a known target to sub-metre precision.
- Default 90° horizontal FOV at 16:9 → **58.7°** vertical.

---

## Architecture

```
index.html              single page, all sections
css/style.css           design system (tokens → components → responsive)
js/app.js               UI wiring, canvas interactions
js/lib/
  slime.js              MT19937, Bedrock + Java slime engines
  triangulation.js      yaw conventions, ray/ring/ring intersections, spiral, pitch
  bayes.js              posterior grid, zone clustering, next-measurement
  detect.js             clue weights, run analysis, evidence package, signatures
  maprender.js          heatfield + geometry renderer
tests/                  unit + browser suites (197 assertions)
```

**Performance:** the heatfield is computed as a typed array and drawn once per change to an
`OffscreenCanvas`. The pulse animation only runs while the map is on screen **and** the tab
is visible, so an idle page costs zero frames. Rendering is throttled through
`requestAnimationFrame` with a pending guard.

**Honesty:** every readout carries uncertainty. Candidates are probabilities, not promises.
Where a method can't work (parallel rays, unknown seed, sampling noise) the UI says so
instead of inventing a number.

---

## Maths reference

| Quantity | Formula |
|---|---|
| Minecraft yaw | `0° = +Z (south)`, `−90° = +X (east)`; direction `(−sin y, cos y)` |
| Two-bearing fix | `t = (Δ × v̂)/(û × v̂)`, conditioning `|sin θ|` |
| Distance ring | `LR = +k` inside `d ± tol`; exponential decay outside |
| Sighting ray | `LR = k·(exp(−½(err/σ)²)·gate(r) − 0.25)` |
| Posterior | `sigmoid(logit prior + Σ w·log LR)` |
| Bits of uncertainty | `H = −Σ p log₂ p` |
| Fibonacci disc | `rᵢ = R√((i+½)/n)`, `θᵢ = i·π(3−√5)` |
| Perspective pitch | `f = H/(2 tan(FOVᵥ/2))`, `pitch = atan(Δy/f)` |
| Pixel→distance | `d = h_real·f/h_px` |
| Bedrock slime | `mt19937((cx·0x1f1f1f1f) ^ cz)() % 10 === 0` |
| Java slime | `s ← (s·0x5deece66d + 0xb) mod 2⁴⁸` |

MIT.
