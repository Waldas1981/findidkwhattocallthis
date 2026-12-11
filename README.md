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

### 0c · BASEHUNT's own neural network

There is no API call and no vendored model here. The site ships a
multi-head perceptron that was specified, trained and verified in this
repository, and runs in your browser through a forward pass written from
scratch in `js/lib/nn.js`.

```text
      input · 8 features
            │
      Dense 24 + ReLU      ┐  shared trunk
            │              │
      Dense 16 + ReLU      ┘
       ┌────┼────────────┬──────────────────┐
     biome  dimension   time (direct input)
       12        3             3
     softmax ×3   ·   cross-entropy
```

892 parameters, 8.5 kB of weights, trained in nine seconds.

**Measured on held-out data** (1000 examples drawn from a seed that never
appears in training; the test suite re-runs this split and fails if the
shipped weights stop reproducing it):

| Head | Network | Nearest-centroid | Majority |
|---|---|---|---|
| Biome | **84.3%** | 67.5% | 7.7% |
| Dimension | **99.1%** | 78.0% | 79.6% |
| Time of day | 100% | 100% | 34.8% |

The trainer refuses to write the weights file unless the network beats
both baselines on the heads where learning is non-trivial. The time head
deliberately reports a **tie**: once you know the sky colour the time is
nearly determined, so a centroid classifier already scores 100% and the
network adds nothing there. Saying so is more useful than claiming a win.

#### The physics that makes it possible

Minecraft does not store a colour per biome. It looks the biome up in a
256×256 colormap keyed by `(temperature, downfall)` and multiplies the
block's greyscale texture by that tint:

```text
rendered = gamma( tint(biome) · texture_shade · light )
```

In linear light, scaling by a grey shade does not move the chromaticity
at all, so chromaticity is invariant to texture mottling. But it is *not*
invariant to coloured light — and this is the crux:

| Condition | Lighting shift | Class separation | Verdict |
|---|---|---|---|
| Raw chromaticity, warm light | 0.109 | 0.029 | hopeless |
| After von Kries adaptation | 2.5×10⁻³ | 0.029 | **41× margin** |

So each pixel's illuminant is estimated from the sky and divided out in
linear light before the network sees it. There is a comment in
`js/lib/synth.js` explaining why the trainer applies the *same* function
the runtime does: the two drifting apart produced a model that scored
84% offline and 25% on real frames, with no error raised anywhere.

#### One correction worth recording

The obvious guess is that sunset warms the ground. It does not.

> “Light is completely monochromatic and cannot be truly colored.”
> “sky light in the Overworld daytime is white.”
> “at night brightness is reduced to about 17% and is shaded blue.”
> — [minecraft.wiki/w/Light](https://minecraft.wiki/w/Light)

A sunset turns the **sky** orange and leaves the **ground** neutral. The
first version of this model had that backwards, which is precisely why it
scored 3/12 on rendered frames. Corrected, it scores 11/12 biomes and
12/12 times of day on the same test.

#### What it cannot do

It identifies biome and dimension from the ground, and time of day from
the sky. It does **not** find coordinates. Biome narrows a search; it
never fixes a position, and the UI says so rather than implying
otherwise. Accuracy is a statement about the built-in forward rendering
model, not about every shader pack or resource pack in existence.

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
npm test               # 323 assertions, no browser needed
npm run test:browser   # 81 more, in jsdom with native canvas
npm run train          # retrain the network, rewrite the weights file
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
