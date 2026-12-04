# skalow-stellarium

> **A fork of [chord-stellarium](https://github.com/chord-observatory/chord-stellarium)**,
> moved to the SKA-Low site at Inyarrimanha Ilgari Bundara: the SKA-Low
> array centre (from ska-ost-array-config), its core stations, one
> station's beam (HPBW about 462.5 / f(MHz) degrees, 50–350 MHz), the
> Murchison's terrain and mulga scrub, and light SKAO branding. The
> stations shown follow an array release (AA* (Mod), AA* or AA4) from
> ska-ost-array-config 5.0.0, and the beam's size follows the observing
> frequency (`f=` in the link). The link keeps the release as `aa=`
> (`aastar_mod`, `aa4`; AA* when absent). The rest
> of this README is the original's and still describes CHORD at DRAO in
> places.

The sky above the CHORD pathfinder at DRAO, computed in the browser: the
408 MHz radio sky, the dishes' beam over any band, 3CRR sources, pulsars,
CHIME's fast radio bursts,
the baseband dumps, stars, planets, the Sun and the Moon, over the real
skyline, at any time.

- Page: <https://telegraphic.github.io/skalow-stellarium/>.
- A link keeps the moment, the view and the beam, for example
  `#t=2026-09-01T20:00:00Z&v=dome&bf=radec&bp=83.63,22.01` (the beam
  tracking Tau A).
  `#kiosk` hides the controls, for wall displays.

The page is static: no server, no live data. The dish pointing is a
choice (Tau A, Cyg A or a declination), not read from the dishes.

## Layout

| Path | What | Edited how |
|---|---|---|
| `docs/index.html` | Markup and styles | by hand |
| `docs/app.js` | State, controls, panels, URL fragment | by hand |
| `docs/astro.js` | Time, frames, Sun, Moon, planets, cosmology (no DOM) | by hand; run the test |
| `docs/proj.js` | Projections: stereographic camera, Mollweide, plate carrée | by hand |
| `docs/skygl.js` | WebGL: the radio sky, daylight, the band-drawn beam, the ground; the made-up clouds and terrain | by hand |
| `docs/atmos.js` | The daylight and twilight sky (scattering model) and its light, tabulated per Sun altitude | by hand |
| `docs/models.js` | The site's dishes (tilted to the pointing) and buildings, as meshes in a small WebGL pass of their own | by hand |
| `docs/layout.js` | The site: the eye (on the block house), the pathfinder and the full array's dishes, the buildings; sources in its header | **by hand** |
| `docs/moon.png` | The Moon's near side (NASA SVS CGI Moon Kit, LRO; public domain) | `tools/make_moon.py` |
| `docs/terrain.png` | Real terrain heights 8 km around the site, for the Landscape | `tools/make_terrain.py` |
| `docs/overlay.js` | Lines, markers, labels, pulsar blinking | by hand |
| `docs/site.json` | Site, array, pointings, calibrators, baseband dumps | **by hand** |
| `docs/catalog.json` | 3CRR, bright GLEAM-X sources, Galactic SNRs, ATNF pulsars, stars, constellations | `tools/build_catalog.py` |
| `docs/sats.js` | Satellites: SGP4 from the snapshot to alt/az at the site, culled to what is near the sky | by hand |
| `docs/sats.json` | Satellite orbits from CelesTrak (OMM): Starlink, OneWeb, ORBCOMM, Meteor-M, crewed stations, the brightest | `tools/make_sats.py`, **run by hand** |
| `docs/vendor/satellite.js` | satellite.js 6.0.2 (SGP4, MIT), one module, vendored unchanged | jsDelivr's `+esm` bundle |
| `docs/frbs.json` | Fast radio bursts: the second CHIME/FRB catalogue's one-off bursts and repeating sources | `tools/make_frbs.py` |
| `docs/sky.png`, `docs/sky.json` | 408 MHz sky, 2048 × 1024, ICRS plate carrée | `tools/make_sky.py` |
| `docs/horizon.json` | Terrain skyline every 0.5° of azimuth (optional: flat without it) | `tools/make_horizon.py` |
| `tools/` | The builders above, and the tests | |

To add a baseband dump or a pointing, edit `docs/site.json`. A dump's sky
position is computed from its time and pointing.

## Publishing

GitHub Pages publishes `docs/` from `main` (deploy from a branch; no
workflow, no build step): a push is a release. `docs/.nojekyll` turns
off Pages' Jekyll pass, so the files are served as they are.

Pages lets browsers cache files for 10 minutes. Someone who loaded the
page just before a push and reloads within those minutes can get new
and old modules together; a second reload clears it.

To look at a change before pushing, serve `docs/` locally
(`python3 -m http.server -d docs`) and open it in a browser.

## Tools

- `tools/build_catalog.py`: downloads 3CRR, psrcat, d3-celestial,
  GLEAM-X DR2 and Green's SNR catalogue and writes
  `docs/catalog.json`. Stdlib only. The radio sources in three layers:
  - **3CRR** (173): complete above 10.9 Jy at 178 MHz, but only north of
    +10° and off the Galactic plane.
  - **GLEAM-X** (DR2, Ross et al. 2024, VizieR VIII/113): sources of 4 Jy
    or more in the 170–231 MHz wide image (about 200 MHz), with the
    catalogue's power-law spectral index. Marked with a 3CRR name within
    3′. 700 sources, all south of +30°. Components are not grouped, so a
    big radio galaxy (Pictor A) can show as more than one source.
  - **Supernova remnants** (310, Green 2024 October): drawn at their
    size; their 1 GHz flux and index give the flux in the band.
  The page scales each source's flux to the band's centre with its index.
  VizieR's servers come and go: the script tries CDS, then CfA.
- `tools/make_sats.py`: snapshots satellite orbits from CelesTrak into
  `docs/sats.json`; commit and push it to update the page. Run by hand
  only: nothing automated connects to CelesTrak, and the page never does.
  CelesTrak takes new data every 2 hours, answers a repeat download
  within that time with HTTP 403, and firewalls an IP after 50 errors in
  2 hours; so the script keeps each group's download in
  `tools/sats_cache/` (git-ignored), reuses any under 2 hours old, asks
  for each other group once (at most 6 requests a run) and writes
  `docs/sats.json` only once all six are in hand. After a refusal, run it
  again when CelesTrak's message says the wait is over. The page draws a satellite only within 14 days of its orbit's
  epoch. Stdlib only.
- `tools/test_sats.mjs`: checks `docs/sats.js` against SatChecker
  (https://satchecker.cps.iau.org) for the ISS, a Meteor-M and a Starlink at
  the snapshot's time; 0.2° tolerance. Calls SatChecker, not CelesTrak.
- `tools/make_frbs.py`: downloads the second CHIME/FRB catalogue's CSV and
  writes `docs/frbs.json`: the one-off bursts, and one entry per repeating
  source at its best-localised burst. Stdlib only.
- `tools/make_sky.py` / `tools/unpack_sky.py`: resample the Haslam map
  into `docs/sky.png` and `docs/sky.json`. `make_sky.py` needs numpy,
  astropy, Pillow and `choco.healpix`, so it runs in choco's venv on the
  choco VM, which also holds the FITS file; the command is in its
  docstring.
- `tools/make_horizon.py`: the skyline from SRTM 1" tiles (AWS Terrain
  Tiles), 2 m above the ground at the site, terrain from 300 m to 80 km,
  with curvature and refraction. Stdlib only. Nearer terrain is left out:
  a 30 m DEM pixel next to the site set 10° of skyline. On 2026-11-15 the
  skyline was 3.8–10.8° high, set by hills 1–9 km away (7.2° due south).
- `tools/astro_ref.py`: astropy positions into `tools/astro_ref.json`
  (choco's venv).
- `tools/test_astro.mjs`: checks `docs/astro.js` against
  `tools/astro_ref.json` under node. Tolerances are in the file. On
  2026-11-15: sources 25", Sun 27", Moon 11", planets 1.8' (Jupiter and
  Saturn 10': JPL's mean elements leave out their great inequality), LST
  within UT1-UTC.
- `tools/shots.mjs`: screenshots in headless Chrome, with console errors,
  for checking a change without a browser at hand. Needs puppeteer in a
  scratch directory (cx69 has the libraries Chrome needs):

```bash
D=/tmp/stellarium-$USER; mkdir -p $D/pp && cd $D/pp && npm init -y >/dev/null
PUPPETEER_CACHE_DIR=$D/cache npm_config_cache=$D/npmcache npm install puppeteer@23.11.1
# copy docs/ to $D/web and tools/shots.mjs to $D/pp, then
python3 -m http.server 8765 --bind 127.0.0.1 --directory $D/web &
PUPPETEER_CACHE_DIR=$D/cache node shots.mjs http://127.0.0.1:8765/ $D/shots 1400x900 \
  ground='t=2026-11-15T06:00:00Z' array='v=dome&f=300-900&beam=array&alt=63&zoom=3.5'
```

## Conventions

- Catalogue positions are ICRS (J2000). The beam is fixed in the local
  frame (ENU): on the meridian at the pointing's declination of date.
- `astro.js` leaves out aberration (20") and refraction and takes UT1 as
  UTC. That is far below the beam's scale.
- Views: Ground (the default: standing at the site, facing south, framing
  the skyline and the beam) and Dome are one stereographic camera that
  turns to any azimuth and tilts from nadir to zenith; Chart is the whole
  sky as a map. With the Horizon layer on, the terrain hides what is below
  the skyline.
- The beam is a model: a Gaussian main lobe for one SKA-Low station
  (HPBW about 462.5 / f(MHz) degrees), without sidelobes.
- The Landscape layer (on by default) holds the scenery of the ground
  and dome views: the daylight, the dishes, the clouds and the terrain.
  Without it the sky is the radio sky alone and the ground is plain.
- The daylight is a model of the clear sky for the Sun's true altitude,
  added over the radio sky (radio waves pass through it). The light on
  the ground, the dishes and the clouds comes from the same model, and
  the Sun goes behind the real skyline.
- The terrain is part real. `terrain.png` (`tools/make_terrain.py`) holds
  SRTM heights for 8 km around the site; from 260 m to 700 m out the
  made-up near ground turns into it, so the hills are the real ones, with
  made-up gullies and firs (more on slopes that face north). `skygl.js`
  bakes the terrain (`terrainAt`) once into four height maps (16-bit
  heights, with brush, boulders and the trees' outlines in the height
  itself) and ray-marches them per pixel. Within 235 m each tree is
  traced inside its outline as a true shape (`treeTrace`): firs in tiers
  of boughs, pines with a trunk under clumps; the ray goes on through
  the gaps. Beyond 750 m, where the maps hold only how many trees stand,
  each tree is drawn where it stands in front of the slope (`farTrees`).
  The real skyline (`horizon.json`) is still what hides the Sun, and
  backs the terrain where the skyline lies beyond the 8 km maps.
- Near the observer the ground is made up: a plain, knolls, sagebrush
  and firs (no lake: there is none on site).
  Within about 40 m the grass stands in relief: each ray is marched down
  through the bunches, which bend in the wind, with wildflowers scattered
  among them.
- The season follows the page's date (`season` in `app.js`): balsamroot
  and lupine flower in spring, yarrow in summer and rabbitbrush in the
  autumn; the grass greens in spring; from late November to early March
  snow lies on the plain and, thicker, up the hills.
  It is levelled where the dishes stand and along the sight line to them,
  so the 2D-drawn dishes are never hidden; the dishes
  shade the ground. Mist lies in the low ground about sunrise and sunset.
- The clouds are made up: fractal noise on a steady wind; they shade the
  ground. While the wind blows the sky redraws every frame, at a lower
  resolution on a slow GPU (`govern` in `app.js`).

## Data and credits

The page's Credits panel lists every source. The stars and constellations
come from d3-celestial (BSD 3-clause; its notice ships in
`docs/catalog.json` and shows in the panel). The code here is under the
BSD 3-clause licence in `LICENSE`.
