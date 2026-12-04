// The observatory page: state, controls, the render loop and the panels.

import * as A from "./astro.js";
import { makeCamera, fitScale, unproject, toPlane, STEREO, MOLL, CAR } from "./proj.js";
import { SkyGL } from "./skygl.js";
import { Overlay, drawPulsarBlink, setFont, COLORS } from "./overlay.js";
import { skyModel } from "./atmos.js";
import { Models } from "./models.js";
import { EYE_M, SITE_BOX, siteModels } from "./layout.js";
import { loadSats, SatSky, STALE_DAYS, SAT_GROUPS } from "./sats.js";

const $ = (id) => document.getElementById(id);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const fmt = (x, d = 1) => (x == null ? "–" : (Math.abs(x) < 0.5 * 10 ** -d ? 0 : Number(x)).toFixed(d));

// [key, label, on by default, swatch colour, panel section: the Layers grid or the Catalogues one]
const LAYERS = [
  ["stars", "Stars", true, "#e8ecff", "layers"],
  ["constellations", "Constellations", false, "rgba(150,170,215,0.7)", "layers"],
  ["ecliptic", "Ecliptic", true, "rgb(240,205,110)", "layers"],
  ["horizon", "Horizon", true, "rgb(150,220,175)", "layers"],
  ["land", "Landscape", true, "#c8b27a", "layers"],
  ["atmos", "Atmosphere", true, "#8ec5ff", "layers"],
  ["stnames", "Station names", true, "#ffffff", "layers"],
  ["labels", "Labels", true, "#c9d3ea", "layers"],
  ["grid_eq", "RA / Dec grid", false, "rgb(150,175,225)", "layers"],
  ["grid_gal", "Galactic grid", false, "rgb(225,165,125)", "layers"],
  ["grid_altaz", "Alt-az grid", false, "rgb(130,205,165)", "layers"],
  ["gleamx", "GLEAM-X", false, "#b9a7ff", "catalogues"],
  ["sources", "3CRR", false, "#ffb46e", "catalogues"],
  ["snrs", "Supernova remnants", false, "#b6e58a", "catalogues"],
  ["pulsars", "Pulsars", false, "#7fdfff", "catalogues"],
  ["planets", "Planets", true, "#eed8b2", "catalogues"],
  ["sunmoon", "Sun and Moon", true, "#ffe08a", "catalogues"],
  ...Object.entries(SAT_GROUPS).map(([g, [label, color]]) => [`sat_${g}`, label, false, color, "satellites"]),
];
const RELEASES = ["aastar_mod", "aastar", "aa4"];      // layout.js siteModels
const SPEEDS = [1, 60, 600, 3600, 21600];
const SKY_STRETCH = [0.06, 0.86];       // sky.png values shown as black and as white
const PANEL_W = 336;
// Where each camera view starts: facing the beam (az0: beamAz()), at the horizon
// or the zenith.  The ground view's tilt (null here) depends on the beam.
const AIM = { ground: { az0: 180, alt0: null }, dome: { az0: 180, alt0: 90 } };
const GROUND_FOV = 100;                  // degrees across the free area at the ground view's start
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const WIND = [0.92, 0.38];               // the made-up wind blows toward east-northeast (unit vector)
const MOON_LIGHT = [0.13, 0.145, 0.165]; // full moonlight on a white surface, exposed linear (bright enough to see by)
const ANIM_MS = 33;                      // frame interval while the wind blows
const RES_START = 1, RES_MIN = 0.35;     // sky pixels per CSS pixel while the wind blows: at first at most, and the least (see govern, landProbe)
const RES_PROBE = 0.25;                  // and for the frame that measures the GPU (landProbe)

const st = {
  live: true, t: Date.now(), playing: true, speed: 1,
  beam: null,                            // where the stations point: { frame: altaz (fixed; the sky drifts through) | radec | gal (tracking), c: [lon, lat] deg }
  view: { kind: "ground", proj: MOLL, frame: "eq", az0: 180, alt0: null, lon0: 0, zoom: null, pan: [0, 0], w: 0, h: 0 },
  band: [150, 150], beamMode: "dish", skyGain: 0.85, release: "aastar",
  layers: Object.fromEntries(LAYERS.map(([k, , on]) => [k, on])),
  selected: null,
};

let site, cat, frbCat, satSky, skyMeta, horizon, gl, models, overlay, data, cam, frame, glParams, dpr = 1;
let glScale = 1, scaleAt = 0, scaleHold = 0, scaleOk = 0, windOn = false, windSkip = false, windDts = [], windStalls = 0;   // the sky canvas's resolution while the wind blows (see govern)
let dirty = true, lastDraw = 0, lastWind = 0, lastPanels = 0, lastHash = 0, hits = [], blink = [];
const nameIndex = new Map();             // search names -> objects

// ---------------------------------------------------------------- loading

async function load() {
  const get = (u) => fetch(u).then((r) => { if (!r.ok) throw new Error(`${u}: ${r.status}`); return r.json(); });
  const img = new Image();
  const imgLoaded = new Promise((ok, bad) => { img.onload = ok; img.onerror = () => bad(new Error("sky.png did not load")); });
  img.src = "sky.png";
  // The skyline is optional: without it the horizon is flat.
  const flat = { alt_deg: new Array(720).fill(0), dist_km: new Array(720).fill(0), step_deg: 0.5, flat: true };
  // The fast radio bursts are optional too: without them the layer is empty.
  // The satellites too (tools/make_sats.py writes sats.json): without them the layer is empty.
  let satCat;
  [site, cat, skyMeta, horizon, frbCat, satCat] = await Promise.all([get("site.json"), get("catalog.json"), get("sky.json"),
    get("horizon.json").catch(() => flat), null, get("sats.json").catch(() => null), imgLoaded]);
  satSky = satCat ? new SatSky(loadSats(satCat), satCat.fetched) : null;
  return img;
}

/** Altitude (deg) of the terrain skyline at azimuth az (deg from north through east). */
function skyline(az) {
  const a = horizon.alt_deg, n = a.length, x = (A.mod360(az) / 360) * n, i = Math.floor(x) % n, f = x - Math.floor(x);
  return a[i] + f * (a[(i + 1) % n] - a[i]);
}

function buildData() {
  const hl = new Set(site.highlight_pulsars);
  const rows = (t) => t.rows.map((r) => Object.fromEntries(t.cols.map((c, i) => [c, r[i]])));
  const common = Object.fromEntries(site.calibrators.filter((c) => c.alias).map((c) => [c.alias, c.name]));   // 3C 405 -> Cyg A
  const sources3c = rows(cat.sources_3crr).map((s) => {
    const o = { type: "3crr", name: common[s.name] ?? s.name, c3: s.name, ra: s.ra, dec: s.dec, s178: s.s178_jy, z: s.z, alpha: s.alpha, fr: s.fr, v: A.vec(s.ra, s.dec) };
    return { ...o, obj: o };
  });
  // Two of site.json's calibrators are in no catalogue here (this 3CRR list
  // lacks Cyg A; Sgr A* is in none), so the 3CRR layer draws them too.
  // Cyg A: Baars et al. (1977)'s spectrum, log S = 4.695 + 0.085 log f - 0.178 (log f)^2,
  // at 178 MHz (9660 Jy) and its slope there.  Sgr A*: no flux.
  const ADDED = { "Cyg A": { s178: 9660, alpha: 0.72 }, "Sgr A*": {} };
  for (const c of site.calibrators.filter((q) => ADDED[q.name])) {
    const o = { type: "3crr", name: c.name, c3: c.alias ?? c.name, ra: c.ra, dec: c.dec, ...ADDED[c.name], kind: c.kind, added: true, v: A.vec(c.ra, c.dec) };
    sources3c.push({ ...o, obj: o });
  }
  const snrs = rows(cat.snrs).map((s) => {
    const others = s.other ? s.other.split(",").map((x) => x.trim()).filter(Boolean) : [];
    const v = A.vec(s.ra, s.dec);
    const o = { type: "snr", name: others[0] || s.name, gname: s.name, others, ra: s.ra, dec: s.dec,
      size: [s.size_a_arcmin, s.size_b_arcmin], kind: s.type, s1000: s.s1000_jy, alpha: s.alpha, v,
      in3c: sources3c.some((c) => A.sepDeg(c.v, v) < 0.2) };   // Cas A, the Crab: with 3CRR on, its label covers it
    return { ...o, obj: o };
  });
  // A compact remnant (10' or less) is the GLEAM-X source on it: with both
  // layers on, the remnant is drawn.
  const compactSnrs = snrs.filter((s) => Math.sqrt(s.size[0] * s.size[1]) <= 10);
  const gleamx = rows(cat.sources_gleamx).map((s) => {
    const v = A.vec(s.ra, s.dec);
    const snr = compactSnrs.find((r) => A.sepDeg(r.v, v) * 60 <= Math.sqrt(r.size[0] * r.size[1]) / 2 + 1);
    const o = { type: "gleamx", name: s.name, ra: s.ra, dec: s.dec, s200: s.s200_jy, alpha: s.alpha, crr: s.crr, inSnr: snr ? snr.name : "", v };
    return { ...o, obj: o };
  });
  const pulsars = rows(cat.pulsars).map((p) => {
    // Flux at 400 MHz, or the 1400 MHz flux scaled with a spectral index of -1.6.
    const flux = p.s400_mjy ?? p.s1400_mjy * (1400 / 400) ** 1.6;
    const o = { type: "pulsar", name: p.name, jname: p.jname, ra: p.ra, dec: p.dec, p0: p.p0_s, dm: p.dm,
      s400: p.s400_mjy, s1400: p.s1400_mjy, assoc: p.assoc, v: A.vec(p.ra, p.dec), highlight: hl.has(p.name) };
    return { ...o, flux, obj: o };
  });
  const stars = rows(cat.stars).map((s) => {
    const o = { type: "star", name: s.name, ra: s.ra, dec: s.dec, mag: s.mag, bv: s.bv, v: A.vec(s.ra, s.dec) };
    return { ...o, rgb: starRGB(s.bv), obj: s.name ? o : null };
  });
  const conLines = cat.constellations.lines.map((seg) => {
    const out = [];
    for (let i = 0; i + 1 < seg.length; i += 2) {
      const a = A.vec(seg[i], seg[i + 1]);
      if (out.length) {                                     // densify long segments so they curve
        const b = out[out.length - 1], n = Math.ceil(A.sepDeg(a, b) / 2);
        for (let k = 1; k < n; k++) out.push(A.norm(b.map((x, j) => x + ((a[j] - x) * k) / n)));
      }
      out.push(a);
    }
    return out;
  });
  const conNames = cat.constellations.names.map(([abbr, name, ra, dec]) => ({ abbr, name, v: A.vec(ra, dec) }));
  const dumps = site.dumps.map((d) => {
    const ms = Date.parse(d.utc), ob = A.observer(ms, site.site);
    const dec = pointingDec(ob, d.pointing);
    const v = A.apply(ob.fromEnu, A.boresightEnu(site.site, dec));
    const [ra, dd] = A.lonlat(v);
    const o = { type: "dump", name: d.name, ms, note: d.note, ra, dec: dd, v };
    return { ...o, label: `dump ${d.utc.slice(5, 10)} ${d.utc.slice(11, 16)}Z`, obj: o };
  });
  // One-off bursts, then the repeating sources (one entry each).
  const frb = (f, repeater) => {
    const o = { type: "frb", name: f.name, ra: f.ra, dec: f.dec, v: A.vec(f.ra, f.dec), err: f.err_deg, dm: f.dm, dmExc: f.dm_exc,
      repeater, fluence: repeater ? f.fluence_max_jy_ms : f.fluence_jy_ms, mjd: repeater ? null : f.mjd,
      bursts: repeater ? f.bursts : 1, first: f.mjd_first, last: f.mjd_last };
    return { ...o, obj: o };
  };
  const frbs = frbCat ? [...rows(frbCat.bursts).map((f) => frb(f, false)), ...rows(frbCat.repeaters).map((f) => frb(f, true))] : [];
  return { sources3c, gleamx, snrs, pulsars, frbs, stars, conLines, conNames, dumps };
}

/** Flux density (Jy) of a catalogue source at f MHz, from its catalogue
 *  flux and spectral index.  Without an index the catalogue's own flux
 *  stands, not extrapolated (GLEAM-X sources without a power-law fit;
 *  Green's SNRs without an index). */
function fluxAt(o, f) {
  if (o.type === "3crr") return o.s178 != null ? o.s178 * (f / 178) ** -(o.alpha ?? 0.8) : null;   // 3CRR: S ~ f^-alpha
  if (o.type === "gleamx") return o.alpha != null ? o.s200 * (f / 200) ** o.alpha : o.s200;
  if (o.type === "snr") return o.s1000 == null ? null : o.alpha != null ? o.s1000 * (f / 1000) ** o.alpha : o.s1000;
  return null;
}

function starRGB(bv) {
  const stops = [[-0.3, [155, 176, 255]], [0, [202, 215, 255]], [0.3, [248, 247, 255]], [0.6, [255, 244, 232]], [1.0, [255, 210, 161]], [1.6, [255, 173, 81]]];
  if (bv == null) return [240, 240, 255];
  if (bv <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (bv <= stops[i][0]) {
      const [b0, c0] = stops[i - 1], [b1, c1] = stops[i], t = (bv - b0) / (b1 - b0);
      return c0.map((v, k) => Math.round(v + t * (c1[k] - v)));
    }
  }
  return stops[stops.length - 1][1];
}

// ---------------------------------------------------------------- the pointing

function pointingSource(id) {
  const p = site.pointings.find((q) => q.id === id);
  return p && site.calibrators.find((c) => c.name === p.source);
}

/** Declination of date a meridian pointing (site.json's pointings) is at. */
function pointingDec(ob, id) {
  const src = pointingSource(id);
  return A.decOfDate(ob, A.vec(src.ra, src.dec));
}

// ---------------------------------------------------------------- time

const tz = () => site.site.tz;
const clockFmt = new Map();
function clock(ms, opts) {
  const key = JSON.stringify(opts);
  if (!clockFmt.has(key)) clockFmt.set(key, new Intl.DateTimeFormat("en-CA", { timeZone: tz(), ...opts }));
  return clockFmt.get(key).format(new Date(ms));
}
const hhmm = (ms) => clock(ms, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const hms = (deg) => {
  const s = Math.floor((A.mod360(deg) / 15) * 3600);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((x) => String(x).padStart(2, "0")).join(":");
};
function inWords(ms) {
  const m = Math.round(Math.abs(ms) / 60000);
  const s = m < 60 ? `${m} min` : m < 2880 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.round(m / 1440)} days`;
  return ms >= 0 ? `in ${s}` : `${s} ago`;
}

function setTime(ms, { live = false, play } = {}) {
  st.t = ms;
  st.live = live;
  if (play !== undefined) st.playing = play;
  if (live) { st.speed = 1; st.playing = true; }
  dirty = true;
  syncTimeControls();
}

// ---------------------------------------------------------------- rendering

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = window.innerWidth, h = window.innerHeight;
  for (const id of ["fg", "ov", "fx"]) { const c = $(id); c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  st.view.w = w; st.view.h = h;
  sizeSky();
  insets();
}

const wide = () => window.innerWidth > 720;
const kiosk = () => document.body.classList.contains("kiosk");
function insets() {
  st.view.insetL = wide() && !kiosk() ? PANEL_W : 0;
  dirty = true;
}

const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/** The Landscape's season at time ms, by the day of the year (as in the
 *  Murchison's mulga shrubland, a typical year): bloom: how far in flower
 *  are the yellow everlastings, mulla mulla (July to October) and white
 *  everlastings (late July to September, after the winter rains) and the
 *  wattles on the scrub (July, August),
 *  each 0 .. 1; green: the grasses greening after the winter rains (0
 *  cured .. 1); snow: none. */
function season(ms) {
  const d = (ms - Date.UTC(new Date(ms).getUTCFullYear(), 0, 1)) / 864e5;
  const span = (a, b, c, e) => smooth(a, b, d) * (1 - smooth(c, e, d));      // rises over a .. b, falls over c .. e
  return {
    bloom: [span(200, 214, 250, 270), span(180, 196, 280, 300), span(212, 228, 258, 278), span(182, 196, 232, 250)],
    green: span(150, 185, 245, 290),
    snow: 0,
  };
}

function computeFrame() {
  const ob = A.observer(st.t, site.site);
  const sun = A.sun(ob), moon = A.moon(ob), phase = A.moonPhase(sun, moon);
  const { enu: boreEnu, j2000: boreJ2000 } = boreAt(ob);
  const decBore = A.decOfDate(ob, boreJ2000);
  const sunAlt = A.altaz(sun.enu)[1];
  const planets = A.planets(ob).map((p) => ({ ...p, obj: { type: "planet", name: p.name, v: p.j2000, au: p.au } }));
  const day = smooth(-12, 4, sunAlt), moonUp = smooth(-2, 6, A.altaz(moon.enu)[1]);
  const moonLin = MOON_LIGHT.map((x) => x * phase.illuminated * moonUp * (1 - day));
  const sunOverHills = smooth(-0.4, 0.4, sunAlt - skyline(A.altaz(sun.enu)[0]));
  const satsOn = new Set(Object.keys(SAT_GROUPS).filter((g) => st.layers[`sat_${g}`]));
  const sats = satsOn.size && satSky ? satSky.at(st.t, ob, sun.j2000).filter((q) => satsOn.has(q.group)) : [];
  const satTrail = st.selected?.type === "sat" && satsOn.has(st.selected.group) ? satSky.track(st.selected.norad, st.t, ob, sun.j2000) : null;
  if (st.selected?.type === "sat") {                     // it moves: the marker follows
    const s = sats.find((q) => q.norad === st.selected.norad);
    if (s) st.selected.v = s.j2000;
  }
  return { ob, sun, moon, phase, planets, sats, satTrail, decBore, boreEnu, boreJ2000, sunAlt, day, sky: st.layers.land ? skyFor(sunAlt) : null, moonLin, sunOverHills };
}

// The real terrain's heights (terrain.png), fetched when the Landscape is first shown.
let terrain = null, terrainAsked = false;
function wantTerrain() {
  if (terrainAsked) return;
  terrainAsked = true;
  const img = new Image();
  img.onload = () => { terrain = img; dirty = true; };
  img.src = "terrain.png";
}

// The daylight sky for each Sun altitude, to 0.2 deg (atmos.js takes tens of ms).
const skyCache = new Map();
function skyFor(sunAlt) {
  const k = Math.round(sunAlt * 5) / 5;
  let m = skyCache.get(k);
  if (!m) {
    m = skyModel(k);
    if (skyCache.size >= 300) skyCache.delete(skyCache.keys().next().value);
    skyCache.set(k, m);
  }
  return m;
}

let monthsCache = { year: null, list: [] };
function sunMonths(ms) {
  const year = new Date(ms).getUTCFullYear();
  if (monthsCache.year !== year) {
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    monthsCache = { year, list: names.map((label, m) => ({ label, v: A.sun(A.observer(Date.UTC(year, m, 1), site.site)).j2000 })) };
  }
  return monthsCache.list;
}

// The beam's frames: input labels, title (hover help) and latitude range.
const BEAM_FRAMES = {
  altaz: { a: "Az", b: "Alt", ta: "Azimuth: degrees east of north", tb: "Altitude above the horizon, degrees", lat: [0, 90] },
  radec: { a: "RA", b: "Dec", ta: "Right ascension (J2000), degrees (hours × 15)", tb: "Declination (J2000), degrees", lat: [-90, 90] },
  gal: { a: "l", b: "b", ta: "Galactic longitude, degrees", tb: "Galactic latitude, degrees", lat: [-90, 90] },
};
const GAL_TO_ICRS = A.transpose(A.ICRS_TO_GAL);

/** The beam centre at observer ob: ENU and J2000 unit vectors. */
function boreAt(ob) {
  const { frame, c } = st.beam;
  if (frame === "altaz") {
    const [az, alt] = c.map((x) => x * A.DEG);
    const enu = [Math.cos(alt) * Math.sin(az), Math.cos(alt) * Math.cos(az), Math.sin(alt)];
    return { enu, j2000: A.apply(ob.fromEnu, enu) };
  }
  const j2000 = frame === "gal" ? A.apply(GAL_TO_ICRS, A.vec(...c)) : A.vec(...c);
  return { enu: A.apply(ob.toEnu, j2000), j2000 };
}

/** The beam centre's [lon, lat] (deg) in frame, at observer ob. */
function boreIn(frame, ob) {
  const b = boreAt(ob);
  return frame === "altaz" ? A.altaz(b.enu) : A.lonlat(frame === "gal" ? A.apply(A.ICRS_TO_GAL, b.j2000) : b.j2000);
}

/** The beam's azimuth: where the ground view starts facing. */
const beamAz = () => boreIn("altaz", A.observer(st.t, site.site))[0];

/** The span of altitude the ground view starts on: from just below the
 *  skyline under the beam, or below the stations, to above the beam (41 deg
 *  up for Tau A, 22 for Cyg A, from SKA-Low). */
function groundSpan() {
  const beamAlt = boreIn("altaz", A.observer(st.t, site.site))[1];
  const lo = st.layers.land ? -15 : skyline(beamAz()) - 4;
  return [lo, Math.min(beamAlt + 8, 95)];
}

/** Start of a camera view; the ground view is centred on groundSpan(). */
function aim(kind) {
  const a = { ...AIM[kind], az0: beamAz() };
  if (a.alt0 == null) { const [lo, hi] = groundSpan(); a.alt0 = Math.round((lo + hi) / 2); }
  return a;
}

/** The ground view starts GROUND_FOV wide across the free area, or wider if
 *  groundSpan() needs it; the other views fit the whole sky. */
function defaultZoom(kind) {
  if (kind !== "ground") return 1;
  const v = st.view, iw = v.w - (v.insetL || 0), ih = v.h - (v.insetB || 0);
  const [lo, hi] = groundSpan();
  const across = iw / (4 * Math.tan((GROUND_FOV / 4) * A.DEG));        // stereographic: x = 2 tan(theta / 2)
  const upDown = ih / (4 * Math.tan(((hi - lo) / 4) * A.DEG));
  return Math.min(across, upDown) / fitScale(STEREO, iw, ih);
}

function render() {
  if (st.layers.land) wantTerrain();
  frame = computeFrame();
  const v = st.view, onSite = v.kind !== "chart";
  if (v.zoom == null) v.zoom = defaultZoom(v.kind);
  cam = makeCamera(v, frame.ob);
  const zoom = cam.s / 180;            // detail level: pixels per radian against a desktop's full view
  glParams = {
    cam, ob: frame.ob, dpr: dpr * glScale, stretch: SKY_STRETCH, skyGain: st.skyGain,
    dome: onSite, atmos: st.layers.atmos, ground: st.layers.horizon, bore: frame.boreEnu,
    beamMode: { off: 0, dish: 1 }[st.beamMode], beamGain: 1, band: st.band, array: site.array,
    sun: frame.sun.enu, moon: frame.moon.enu, moonLin: frame.moonLin,
    land: st.layers.land && !!terrain, terrain, time: windTime(), wind: WIND, eyeH: EYE_M,
    arrayBox: arrayBox(), sunOverHills: frame.sunOverHills, season: season(st.t),
  };
  if (frame.sky) gl.setSky(frame.sky);
  gl.draw(glParams);
  if (models && onSite && st.layers.land) {
    models.draw({
      cam, ob: frame.ob, site: siteModels(st.release), full: st.release,
      light: { sun: frame.sun.enu, moon: frame.moon.enu, sunLin: frame.sky.sunLin.map((x) => x * frame.sunOverHills),
        ambLin: frame.sky.ambLin, moonLin: frame.moonLin, strength: frame.sky.strength,
        cloud: (P) => (st.layers.atmos ? gl.cloudShade(P, frame.sun.enu, glParams.time, WIND) : 1) },
    });
  } else models?.clear();
  const centre = unproject(cam, v.w / 2, v.h / 2);
  const res = overlay.draw({
    cam, dpr, ob: frame.ob, zoom, layers: { ...st.layers, beam: st.beamMode !== "off" }, data, skyline, stations: siteModels(st.release).stations,
    dome: onSite, ground: v.kind === "ground", day: st.layers.atmos ? frame.day : 0, sun: frame.sun, moon: frame.moon, phase: frame.phase,
    sunObj: { type: "sun", name: "Sun", v: frame.sun.j2000 }, moonObj: { type: "moon", name: "Moon", v: frame.moon.j2000 },
    planets: frame.planets, sats: frame.sats, satTrail: frame.satTrail, flux: (o) => fluxAt(o, fCentre()),
    decBore: frame.decBore, boreJ2000: frame.boreJ2000, band: st.band, array: site.array,
    sunMonths: sunMonths(st.t), clock: hhmm, selected: st.selected,
    lon0Label: centre ? A.lonlat(centre)[0] : 0,
  });
  hits = res.hits;
  blink = res.pulsars;
}

/** The array's pad (the core, bare and level): centre east, north and half-sizes (m) from the observer. */
const arrayBox = () => SITE_BOX;

function sizeSky() {
  const c = $("sky"), s = dpr * glScale;
  c.width = Math.round(st.view.w * s);
  c.height = Math.round(st.view.h * s);
  dirty = true;
}

/** While the wind blows the sky redraws every ANIM_MS.  A GPU that cannot
 *  keep up stretches the interval to its time per frame, and that time
 *  goes as the pixels drawn.  So, from the median of six intervals: when
 *  behind, the sky canvas shrinks at once to the size that keeps up (to
 *  RES_MIN at least), or back to the last size that kept up if that is
 *  larger (the interval counts whole display frames, so it overstates the
 *  cost); when keeping up, it grows a step toward the screen's resolution.  The steps follow each other at once until one has to be
 *  undone; after that each waits 2 s, then twice as long after each undo
 *  (to 1 min).  An interval over 0.5 s is a stall and not the wind's
 *  cost, unless the next is too: then the canvas shrinks on those two.
 *  dt: ms since the last wind frame. */
function govern(dt, now) {
  if (windSkip) { windSkip = false; return false; }   // after a full render
  let m;
  if (dt > 500) {
    if (++windStalls < 2) return false;
    m = dt;
  } else {
    windStalls = 0;
    windDts.push(dt);
    if (windDts.length < 6) return false;
    m = windDts.sort((a, b) => a - b)[3];
  }
  const r = dpr * glScale;
  windDts.length = 0;
  let next = r;
  if (m > 1.35 * ANIM_MS) {
    next = Math.max(RES_MIN, r * Math.sqrt((0.9 * ANIM_MS) / m), scaleOk < r ? scaleOk : 0);
    scaleHold = Math.min(60000, Math.max(2000, 2 * scaleHold));
  } else if (m < 1.15 * ANIM_MS) {
    scaleOk = r;
    if (now - scaleAt > scaleHold) next = Math.min(dpr, r * 1.25);
  }
  if (Math.abs(next - r) < 0.01) return false;
  glScale = next / dpr;
  scaleAt = now;
  sizeSky();
  return true;
}

/** Once the Landscape can be drawn: draw it small, time a frame of it,
 *  and start the wind at the resolution this GPU can keep up with (the
 *  time goes as the pixels), so a slow GPU does not first freeze on a
 *  full-size frame.  govern takes over from there. */
function landProbe() {
  if (!windOn) return undefined;
  const sync = () => { gl.sync(); return performance.now(); };
  glScale = RES_PROBE / dpr;
  sizeSky();
  const t0 = performance.now();
  render();
  const t1 = sync();
  let ms = Infinity;                                    // the least of three: a program's first frames are slow
  for (let i = 0, ta = t1; i < 3; i++) { gl.draw(glParams); const tb = sync(); ms = Math.min(ms, tb - ta); ta = tb; }
  const r = Math.min(dpr, RES_START, Math.max(RES_MIN, RES_PROBE * Math.sqrt((0.6 * ANIM_MS) / ms)));
  console.info(`Landscape: compiled in ${Math.round(gl.compileMs)} ms, maps built in ${Math.round(gl.bakeMs)} ms, first frame ${Math.round(t1 - t0)} ms, ` +
    `${ms.toFixed(1)} ms a frame at ${RES_PROBE} px, so ${r.toFixed(2)} px; ${gl.renderer()}`);
  glScale = r / dpr;
  scaleHold = scaleOk = 0;
  windDts.length = 0;
  windSkip = true;
  sizeSky();
  return ms;
}

/** Seconds of wind (wall clock, not the page's clock; wraps daily). */
const windTime = () => (performance.now() / 1000) % 86400;
const windBlows = () => st.layers.land && !!terrain && st.view.kind !== "chart" && !reducedMotion;

function loop(now) {
  requestAnimationFrame(loop);
  const dt = now - (loop.prev ?? now);
  loop.prev = now;
  if (st.live) {
    const t = Date.now();
    if (t - st.t > 1000) { st.t = t; dirty = true; }
  } else if (st.playing) {
    st.t += dt * st.speed;
    if (st.speed > 1 || st.speed < 0) dirty = true;
    else if (now - lastDraw > 1000) dirty = true;
  }
  if (stepPan(now)) dirty = true;
  if (windBlows() !== windOn) {           // the Landscape starts or stops moving
    windOn = !windOn;
    glScale = windOn ? Math.min(1, RES_START / dpr) : 1;
    scaleHold = scaleOk = 0;
    windDts.length = 0;
    sizeSky();
  }
  if (dirty) {
    dirty = false;
    lastDraw = lastWind = now;
    windSkip = true;
    render();
    if (now - lastPanels > (st.playing && Math.abs(st.speed) > 1 ? 250 : 900)) { lastPanels = now; panels(); }
    if (now - lastHash > 700) { lastHash = now; writeHash(); }
  } else if (glParams && windOn && now - lastWind > ANIM_MS) {
    const resized = govern(now - lastWind, now);
    lastWind = now;
    glParams.time = windTime();
    if (resized) { dirty = false; windSkip = true; render(); } else gl.draw(glParams);
  }
  if (st.layers.pulsars && blink.length) drawPulsarBlink($("fx").getContext("2d"), blink, now / 1000, dpr, st.view.w, st.view.h, reducedMotion);
  else if (loop.blinked) $("fx").getContext("2d").clearRect(0, 0, $("fx").width, $("fx").height);
  loop.blinked = st.layers.pulsars && blink.length > 0;
}

// ---------------------------------------------------------------- panels

function panels() {
  const f = frame, ob = f.ob;
  $("t-local").textContent = clock(st.t, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short" });
  $("t-utc").textContent = `UTC ${new Date(st.t).toISOString().slice(0, 19).replace("T", " ")}`;
  $("t-lst").textContent = `LST ${hms(ob.last)} · Sun ${fmt(f.sunAlt, 0)}° · Moon ${Math.round(f.phase.illuminated * 100)}%`;
  if (document.activeElement !== $("t-input")) $("t-input").value = new Date(st.t).toISOString().slice(0, 19);
  inBeam();
  $("sats-note").textContent = !satSky ? "no data" : satSky.usable(st.t) ? "" : `orbits good ±${STALE_DAYS} d of ${satSky.fetched.slice(0, 10)}`;
  if (st.selected) card(st.selected);
}

const fCentre = () => Math.sqrt(st.band[0] * st.band[1]);

function tagFor(o) {
  return { "3crr": ["3C", "t-src"], pulsar: ["PSR", "t-psr"], frb: ["FRB", "t-frb"], dump: ["dump", "t-dump"],
    planet: ["planet", "t-planet"], gleamx: ["GLEAM-X", "t-gleamx"], snr: ["SNR", "t-snr"],
    sun: ["Sun", "t-sun"], moon: ["Moon", "t-moon"], star: ["star", "t-star"], sat: ["sat", "t-sat"] }[o.type];
}
const tagHtml = (o) => { const [t, c] = tagFor(o); return `<span class="tag ${c}">${t}</span>`; };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** What the in-beam and coming-up lists consider: the catalogues whose
 *  layers are on (a GLEAM-X source that is also a 3CRR one counts once). */
function candidates() {
  const L = st.layers;
  return [
    ...(L.sources ? data.sources3c.map((s) => s.obj) : []),
    ...(L.gleamx ? data.gleamx.filter((s) => !(L.sources && s.crr) && !(L.snrs && s.inSnr)).map((s) => s.obj) : []),
    ...(L.snrs ? data.snrs.filter((s) => !(L.sources && s.in3c)).map((s) => s.obj) : []),
    ...(L.pulsars ? data.pulsars.filter((p) => p.highlight || p.flux >= 20).map((p) => p.obj) : []),
    ...(L.sunmoon ? [{ type: "sun", name: "Sun", v: frame.sun.j2000 }, { type: "moon", name: "Moon", v: frame.moon.j2000 }] : []),
    ...(L.planets ? frame.planets.map((p) => p.obj) : []),
    ...frame.sats.map((q) => q.obj),
  ];
}

function listItems(el, items, empty) {
  el.innerHTML = items.length ? "" : `<li class="empty">${empty}</li>`;
  for (const it of items) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="n">${tagHtml(it.o)}${esc(it.o.name)}</span><span class="v">${it.v}</span>${it.d ? `<span class="d">${it.d}</span>` : ""}`;
    li.onclick = () => select(it.o, true);
    el.appendChild(li);
  }
}

function inBeam() {
  const fc = fCentre(), half = A.hpbwDeg(site.array, st.band[0]) / 2;
  $("inbeam-f").textContent = `gain at ${Math.round(fc)} MHz`;
  const items = [];
  for (const o of candidates()) {
    const off = A.sepDeg(o.v, frame.boreJ2000);
    if (off > half) continue;
    const db = 10 * Math.log10(Math.max(A.primaryBeam(site.array, fc, off), 1e-9));
    items.push({ o, off, v: `${fmt(off, 1)}° · ${fmt(db, 1)} dB` });
  }
  items.sort((a, b) => a.off - b.off);
  listItems($("inbeam"), items.slice(0, 8), "Nothing catalogued within the half-power width.");
}

// ---------------------------------------------------------------- the card

function select(o, focus = false) {
  st.selected = o;
  dirty = true;
  if (!o) { $("card").hidden = true; return; }
  if (focus) lookAt(o.v);
  card(o);
}

/** Turn the view to the J2000 vector v over about 0.8 s (at once with
 *  reduced motion): the angles ease, az0 and lon0 the short way round. */
function panTo(v) {
  const view = st.view, from = { az0: view.az0, alt0: view.alt0, lon0: view.lon0, pan: view.pan };
  lookAt(v);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const keys = view.kind !== "chart" ? ["az0", "alt0"] : ["lon0"];
  view.anim = { t0: performance.now(), keys: keys.map((k) => {
    const d = k === "alt0" ? view[k] - from[k] : ((view[k] - from[k] + 540) % 360) - 180;
    return [k, from[k], d];
  }) };
  if (view.kind === "chart") view.pan = from.pan;        // lookAt recentres it at the end
  for (const [k, a] of view.anim.keys) view[k] = a;
}

/** One step of panTo's animation; true while it runs. */
function stepPan(now) {
  const view = st.view, a = view.anim;
  if (!a) return false;
  const x = Math.min((now - a.t0) / 800, 1), e = x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;   // ease in-out
  for (const [k, from, d] of a.keys) view[k] = k === "alt0" ? from + d * e : A.mod360(from + d * e);
  if (x >= 1) { view.anim = null; if (view.kind === "chart") view.pan = [0, 0]; }
  return true;
}

function lookAt(v) {
  const view = st.view;
  if (view.kind !== "chart") {
    const [az, alt] = A.altaz(A.apply(frame.ob.toEnu, v));
    view.az0 = az; view.alt0 = clamp(alt, -90, 90);
  } else {
    const [lon] = A.lonlat(view.frame === "gal" ? A.apply(A.ICRS_TO_GAL, v) : v);
    view.lon0 = lon; view.pan = [0, 0];
  }
  dirty = true;
}

function card(o) {
  const ob = frame.ob, el = $("card"), fc = fCentre();
  if (o.type === "sun") o.v = frame.sun.j2000;           // they move: follow the current frame
  if (o.type === "moon") o.v = frame.moon.j2000;
  if (o.type === "planet") Object.assign(o, frame.planets.find((p) => p.name === o.name).obj);
  const sat = o.type === "sat" ? frame.sats.find((q) => q.norad === o.norad) : null;
  if (sat) o.v = sat.j2000;
  const [ra, dec] = A.lonlat(o.v);
  const [az, alt] = A.altaz(A.apply(ob.toEnu, o.v));
  const off = A.sepDeg(o.v, frame.boreJ2000);
  const ddec = A.decOfDate(ob, o.v) - frame.decBore;
  const dt = A.msToTransit(ob, o.v);
  const decStr = `${dec >= 0 ? "+" : "−"}${fmt(Math.abs(dec), 2)}°`;
  const rows = [];
  let kind = "", note = "";
  // Spectral indices are shown one way for every catalogue: S ~ f^alpha.
  const atBand = (s, note = "") => rows.push([`Flux, ${Math.round(fc)} MHz`, s == null ? "–" : `${fmt(s, s < 10 ? 2 : 1)} Jy${note}`]);
  if (o.type === "3crr" && o.added) {
    kind = `Radio source · ${o.kind}${o.c3 !== o.name ? ` · ${o.c3}` : ""}`;
    if (o.s178 != null) {
      rows.push(["Flux, 178 MHz", `${fmt(o.s178, 0)} Jy (Baars et al. 1977)`]);
      atBand(fluxAt(o, fc));
    }
    note = o.s178 != null ? "Not in the page's 3CRR list, so added to the layer by hand."
      : "The compact source at the centre of the Galaxy, inside the bright, extended Sgr A complex. Not in any catalogue here, so added to the 3CRR layer by hand; no flux is given.";
  } else if (o.type === "3crr") {
    kind = `Radio source · 3CRR${o.c3 !== o.name ? ` · ${o.c3}` : ""}`;
    rows.push(["Flux, 178 MHz", `${fmt(o.s178, 1)} Jy`]);
    if (o.alpha != null) rows.push(["Spectral index", `${fmt(-o.alpha, 2)} (178–750 MHz)`]);
    atBand(fluxAt(o, fc), o.alpha == null ? " (index −0.8 assumed)" : "");
    if (o.z != null) rows.push(["Redshift", fmt(o.z, 3)]);
    rows.push(["Class", { 1: "FR I", 2: "FR II" }[o.fr] ?? "compact"]);
  }
  if (o.type === "gleamx") {
    kind = `Radio source · GLEAM-X${o.crr ? ` · ${o.crr}` : ""}`;
    if (o.inSnr) rows.push(["In", `the supernova remnant ${esc(o.inSnr)}`]);
    rows.push(["Flux, 200 MHz", `${fmt(o.s200, 2)} Jy`]);
    rows.push(["Spectral index", o.alpha != null ? `${fmt(o.alpha, 2)} (power-law fit, 72–231 MHz)` : "unknown"]);
    atBand(fluxAt(o, fc), o.alpha == null ? " (the 200 MHz flux: not extrapolated)" : "");
  }
  if (o.type === "snr") {
    kind = `Supernova remnant · ${o.gname}${o.kind ? ` · type ${o.kind}` : ""}`;
    if (o.others.length > 1) rows.push(["Also", esc(o.others.slice(1).join(", "))]);
    rows.push(["Size", `${fmt(o.size[0], 1)}${o.size[1] !== o.size[0] ? ` × ${fmt(o.size[1], 1)}` : ""}′`]);
    rows.push(["Flux, 1 GHz", o.s1000 != null ? `${fmt(o.s1000, 1)} Jy` : "–"]);
    rows.push(["Spectral index", o.alpha != null ? fmt(o.alpha, 2) : "unknown"]);
    atBand(fluxAt(o, fc), o.alpha == null && o.s1000 != null ? " (the 1 GHz flux: not extrapolated)" : "");
  }
  if (o.type === "pulsar") {
    kind = `Pulsar · ${o.jname}${o.assoc ? ` · ${o.assoc.replace(/,/g, ", ")}` : ""}`;
    rows.push(["Period", o.p0 < 0.1 ? `${fmt(o.p0 * 1000, 2)} ms` : `${fmt(o.p0, 4)} s`]);
    rows.push(["DM", o.dm != null ? `${fmt(o.dm, 2)} pc cm⁻³` : "–"]);
    rows.push(["Flux", `${o.s400 != null ? `${fmt(o.s400, 1)} mJy at 400 MHz` : ""}${o.s400 != null && o.s1400 != null ? ", " : ""}${o.s1400 != null ? `${fmt(o.s1400, 2)} mJy at 1400` : ""}`]);
  }
  if (o.type === "frb") {
    const utc = (mjd, n) => new Date((mjd - 40587) * 86400000).toISOString().slice(0, n).replace("T", " ");
    kind = `${o.repeater ? "Repeating fast radio burst" : "Fast radio burst"} · CHIME/FRB`;
    if (o.repeater) {
      rows.push(["Bursts", `${o.bursts} in the catalogue`]);
      rows.push(["Seen", `${utc(o.first, 10)} to ${utc(o.last, 10)}`]);
    } else rows.push(["Arrived", `${utc(o.mjd, 19)} UTC, once`]);
    rows.push(["DM", `${fmt(o.dm, 1)} pc cm⁻³${o.dmExc != null ? ` (${fmt(Math.max(o.dmExc, 0), 0)} from beyond the Galaxy)` : ""}`]);
    if (o.fluence != null) rows.push([o.repeater ? "Brightest burst" : "Fluence", `${fmt(o.fluence, o.fluence < 10 ? 1 : 0)} Jy ms (400–800 MHz)`]);
    if (o.err != null) rows.push(["Position", o.err < 0.005 ? "known to better than 0.01°" : `good to about ${fmt(o.err, 2)}°`]);
    note = o.repeater ? "A source that has burst more than once. Nobody can say when the next burst will come."
      : "A single flash a few milliseconds long, almost certainly from another galaxy. The catalogue has no second burst from here.";
  }
  if (o.type === "star") { kind = "Star"; rows.push(["Magnitude", fmt(o.mag, 2)]); }
  if (o.type === "dump") {
    kind = "Baseband dump";
    rows.push(["Taken", `${new Date(o.ms).toISOString().slice(0, 19).replace("T", " ")} UTC`]);
    note = o.note;
  }
  if (o.type === "sun") kind = `Altitude ${fmt(alt, 1)}°`;
  if (o.type === "moon") kind = `${Math.round(frame.phase.illuminated * 100)}% illuminated · altitude ${fmt(alt, 1)}°`;
  if (o.type === "planet") {
    kind = "Planet";
    rows.push(["Distance", `${fmt(o.au, 3)} au · light ${fmt((o.au * 499.005) / 60, 1)} min`]);
  }
  if (o.type === "sat") {
    kind = `Satellite · ${SAT_GROUPS[o.group][0]}`;
    rows.push(["NORAD id", o.norad]);
    if (sat) rows.push(["Range", `${fmt(sat.rangeKm, 0)} km`], ["Sunlit", sat.lit ? "yes" : "no, in Earth's shadow"]);
    else rows.push(["Now", "below the horizon"]);
    const age = Math.abs(st.t - o.epochMs) / 36e5;
    rows.push(["Orbit", `CelesTrak's, ${age < 48 ? `${fmt(age, 0)} h` : `${fmt(age / 24, 1)} days`} ${st.t > o.epochMs ? "before" : "after"} this time`]);
  }
  rows.push(["RA, Dec (J2000)", `${hms(ra)}, ${decStr}`]);
  rows.push(["Alt, az now", `${fmt(alt, 1)}°, ${fmt(az, 1)}°`]);
  if (o.type !== "sat") {
    rows.push(["Next transit", `${hhmm(st.t + dt)} (${inWords(dt)})`]);
    rows.push(["From the beam centre's dec", `${fmt(Math.abs(ddec), 2)}° ${ddec >= 0 ? "north" : "south"}`]);
  }
  const g = A.primaryBeam(site.array, fc, off);
  rows.push(["From the beam", `${fmt(off, 2)}°${g > 1e-4 ? ` (${fmt(10 * Math.log10(g), 1)} dB at ${Math.round(fc)} MHz)` : ""}`]);
  const facts = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
  // Rebuild only for a new object; a refresh changes the numbers alone, so a
  // button is never replaced under the pointer.
  if (el.dataset.obj === `${o.type}:${o.name}` && !el.hidden) {
    el.querySelector(".kind").textContent = kind;
    el.querySelector(".facts").innerHTML = facts;
    return;
  }
  el.dataset.obj = `${o.type}:${o.name}`;
  el.innerHTML = `<button class="close" aria-label="Close">×</button><h3>${esc(o.name)}</h3><div class="kind">${esc(kind)}</div>`
    + `<dl class="facts">${facts}</dl>`
    + (note ? `<p>${esc(note)}</p>` : "")
    + `<div class="row"${o.type === "sat" ? ' style="display:none"' : ""}><button class="btn" id="go-transit">Go to the transit</button>${o.type === "dump" ? '<button class="btn" id="go-dump">Go to the dump</button>' : ""}</div>`;
  el.hidden = false;
  el.querySelector(".close").onclick = () => select(null);
  el.querySelector("#go-transit").onclick = () => {
    const sel = st.selected;
    if (!sel) return;
    setTime(st.t + A.msToTransit(frame.ob, sel.v), { play: false });
    lookAt(frame.boreJ2000);
  };
  const gd = el.querySelector("#go-dump");
  if (gd) gd.onclick = () => { setTime(o.ms, { play: false }); };
}

// ---------------------------------------------------------------- controls

function syncTimeControls() {
  $("live").setAttribute("aria-pressed", String(st.live));
  $("play").textContent = st.playing ? "❚❚" : "▶";
  const s = st.speed, abs = Math.abs(s);
  $("speed").textContent = !st.playing ? "paused" : `${s < 0 ? "−" : ""}${abs >= 3600 ? `${abs / 3600} h/s` : abs >= 60 ? `${abs / 60} min/s` : `${abs}×`}`;
}

function stepSpeed(dir) {
  const i = SPEEDS.indexOf(Math.abs(st.speed)), sign = Math.sign(st.speed) || 1;
  let s;
  if (sign === dir) s = dir * SPEEDS[Math.min(i + 1, SPEEDS.length - 1)];
  else s = i > 0 ? sign * SPEEDS[i - 1] : dir;
  st.live = false; st.playing = true; st.speed = s;
  syncTimeControls();
}

/** Point the beam at [lon, lat] (deg) in frame (BEAM_FRAMES). */
function setPointing(frame, lon, lat) {
  const F = BEAM_FRAMES[frame];
  st.beam = { frame, c: [A.mod360(lon), clamp(lat, ...F.lat)] };
  for (const b of document.querySelectorAll("[data-bframe]")) b.setAttribute("aria-pressed", String(b.dataset.bframe === frame));
  $("beam-a-l").textContent = F.a; $("beam-b-l").textContent = F.b;
  $("beam-a").title = F.ta; $("beam-b").title = F.tb;
  $("beam-a").setAttribute("aria-label", F.ta); $("beam-b").setAttribute("aria-label", F.tb);
  $("beam-a").value = fmt(st.beam.c[0], 2); $("beam-b").value = fmt(st.beam.c[1], 2);
  dirty = true;
}

function setView(kind) {
  const v = st.view;
  v.anim = null;
  if (kind !== v.kind) {
    v.kind = kind; v.zoom = defaultZoom(kind); v.pan = [0, 0];
    if (AIM[kind]) Object.assign(v, aim(kind));
    if (kind === "chart" && frame) lookAt(frame.boreJ2000);
  }
  for (const b of document.querySelectorAll("[data-view]")) b.setAttribute("aria-pressed", String(b.dataset.view === v.kind));
  for (const b of document.querySelectorAll("[data-frame]")) b.setAttribute("aria-pressed", String(b.dataset.frame === v.frame));
  for (const b of document.querySelectorAll("[data-proj]")) b.setAttribute("aria-pressed", String(Number(b.dataset.proj) === v.proj));
  $("chart-opts").style.display = v.kind === "chart" ? "" : "none";
  dirty = true;
}

// ponytail: one observing frequency (st.band stays a [lo, hi] pair for the shader and the link).
function setBand(lo, hi) {
  lo = clamp(Math.round(lo), 50, 350); hi = clamp(Math.round(hi), 50, 350);
  if (lo > hi) [lo, hi] = [hi, lo];
  st.band = [lo, hi];
  $("beam-f").value = lo;
  $("beam-f-v").textContent = `${lo} MHz · ${fmt(A.hpbwDeg(site.array, lo), 1)}°`;
  dirty = true;
}

function setBeam(mode) {
  st.beamMode = mode;
  for (const b of document.querySelectorAll("[data-beam]")) b.setAttribute("aria-pressed", String(b.dataset.beam === mode));
  $("bframes").hidden = $("beam-coords").hidden = mode === "off";
  dirty = true;
}

function setRelease(r) {
  st.release = r;
  for (const b of document.querySelectorAll("[data-release]")) b.setAttribute("aria-pressed", String(b.dataset.release === r));
  dirty = true;
}

function wireControls() {
  $("site-name").textContent = site.site.name;
  $("live").onclick = () => setTime(Date.now(), { live: true });
  $("play").onclick = () => { if (st.live) { st.live = false; st.playing = false; } else st.playing = !st.playing; syncTimeControls(); dirty = true; };
  $("ffw").onclick = () => stepSpeed(1);
  $("rew").onclick = () => stepSpeed(-1);
  $("t-input").onchange = (e) => { const ms = Date.parse(`${e.target.value}Z`); if (!Number.isNaN(ms)) setTime(ms, { play: false }); };

  for (const b of document.querySelectorAll("[data-view]")) b.onclick = () => setView(b.dataset.view);
  for (const b of document.querySelectorAll("[data-frame]")) b.onclick = () => { st.view.frame = b.dataset.frame; if (frame) lookAt(frame.boreJ2000); setView(st.view.kind); };
  for (const b of document.querySelectorAll("[data-proj]")) b.onclick = () => { st.view.proj = Number(b.dataset.proj); st.view.zoom = 1; st.view.pan = [0, 0]; setView(st.view.kind); };
  for (const b of document.querySelectorAll("[data-beam]")) b.onclick = () => setBeam(b.dataset.beam);
  for (const b of document.querySelectorAll("[data-release]")) b.onclick = () => setRelease(b.dataset.release);
  $("beam-go").onclick = () => panTo(boreAt(A.observer(st.t, site.site)).j2000);   // the beam now, not as last drawn
  // Remember which panel sections this viewer collapsed (a convenience: storage may be blocked).
  for (const d of document.querySelectorAll("details[id^=sec-]")) {
    try { if (localStorage.getItem(d.id) === "closed") d.open = false; } catch {}
    d.addEventListener("toggle", () => { try { localStorage.setItem(d.id, d.open ? "open" : "closed"); } catch {} });
  }
  $("beam-f").oninput = (e) => setBand(e.target.value, e.target.value);
  $("beam-a").onchange = $("beam-b").onchange = () => {
    const a = parseFloat($("beam-a").value), b = parseFloat($("beam-b").value);
    setPointing(st.beam.frame, ...(Number.isFinite(a) && Number.isFinite(b) ? [a, b] : st.beam.c));   // junk: put the old values back
  };
  // A new frame keeps the beam where it is now, in the new frame's terms.
  for (const b of document.querySelectorAll("[data-bframe]")) b.onclick = () => setPointing(b.dataset.bframe, ...boreIn(b.dataset.bframe, A.observer(st.t, site.site)));

  for (const [k, label, , color, where] of LAYERS) {
    const box = $(where);
    const l = document.createElement("label");
    l.innerHTML = `<input type="checkbox" data-layer="${k}"><span class="sw" style="background:${color}"></span>${label}`;
    const cb = l.querySelector("input");
    cb.checked = st.layers[k];
    cb.onchange = () => { st.layers[k] = cb.checked; dirty = true; };
    box.appendChild(l);
  }
  $("sky-gain").value = Math.round(st.skyGain * 100);
  $("sky-gain").oninput = (e) => { st.skyGain = e.target.value / 100; dirty = true; };

  const names = nameIndex;
  const add = (o) => { if (o && o.name && !names.has(o.name)) names.set(o.name, o); };
  data.sources3c.forEach((s) => { add(s.obj); if (!names.has(s.c3)) names.set(s.c3, s.obj); });
  data.gleamx.forEach((s) => add(s.obj));
  data.snrs.forEach((s) => { add(s.obj); for (const n of [s.gname, ...s.others]) if (!names.has(n)) names.set(n, s.obj); });
  data.pulsars.forEach((p) => { add(p.obj); if (p.jname !== p.name) names.set(p.jname, p.obj); });
  data.stars.forEach((s) => add(s.obj));
  $("names").innerHTML = ["Sun", "Moon", ...A.PLANETS, ...names.keys()].map((n) => `<option value="${esc(n)}">`).join("");
  $("search").onchange = (e) => {
    const q = e.target.value.trim();
    const planet = frame.planets.find((p) => p.name === q);
    const o = q === "Sun" ? { type: "sun", name: "Sun", v: frame.sun.j2000 } : q === "Moon" ? { type: "moon", name: "Moon", v: frame.moon.j2000 }
      : planet ? planet.obj : names.get(q);
    if (o) { select(o, true); e.target.value = ""; e.target.blur(); }
  };

  $("toggle").onclick = () => { const open = document.body.classList.toggle("panel-open"); $("toggle").setAttribute("aria-expanded", String(open)); };
  $("credits-btn").onclick = () => $("credits").showModal();
  $("credits-close").onclick = () => $("credits").close();
  wireExplain();
  credits();

  window.addEventListener("keydown", (e) => {
    if (e.target.matches("input, select, textarea")) return;
    if (e.key === " ") { e.preventDefault(); $("play").click(); }
    else if (e.key === "n" || e.key === "N") $("live").click();
    else if (e.key === "d" || e.key === "D") setView({ ground: "dome", dome: "chart", chart: "ground" }[st.view.kind]);
    else if (e.key === "+" || e.key === "=") zoomBy(1.25, st.view.w / 2, st.view.h / 2);
    else if (e.key === "-") zoomBy(0.8, st.view.w / 2, st.view.h / 2);
    else if (e.key === "Escape") select(null);
    else if (e.key.startsWith("Arrow")) {
      const d = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] }[e.key];
      panBy(d[0], d[1]);
    }
  });
}

// ---------------------------------------------------------------- pointer: drag, zoom, pick

function panBy(dx, dy) {
  const v = st.view, s = cam.s;
  $("hint").hidden = true;                                  // they have found it
  if (v.kind !== "chart") {
    // Turning by the angle dragged at the centre: a turn in azimuth covers
    // less sky toward the zenith and nadir, so it is scaled up there.
    v.az0 = A.mod360(v.az0 - (dx / s) / A.DEG / Math.max(Math.cos(v.alt0 * A.DEG), 0.25));
    v.alt0 = clamp(v.alt0 + (dy / s) / A.DEG, -90, 90);
  } else {
    v.pan = [v.pan[0] - dx / s, v.pan[1] + dy / s];
  }
  dirty = true;
}

function zoomBy(k, x, y) {
  const v = st.view;
  $("hint").hidden = true;
  const before = cam && unproject(cam, x, y);
  const pBefore = cam && toPlane(cam, x, y);
  v.zoom = clamp(v.zoom * k, 0.6, 60);
  cam = makeCamera(v, frame.ob);
  if (v.kind === "chart" && pBefore) {
    const pAfter = toPlane(cam, x, y);
    v.pan = [v.pan[0] + pBefore[0] - pAfter[0], v.pan[1] + pBefore[1] - pAfter[1]];
  } else if (v.kind !== "chart" && before) {
    const after = unproject(cam, x, y);
    if (after) {
      const [az1, alt1] = A.altaz(A.apply(frame.ob.toEnu, before)), [az2, alt2] = A.altaz(A.apply(frame.ob.toEnu, after));
      if (Math.abs(v.alt0) < 85) v.az0 = A.mod360(v.az0 + ((az1 - az2 + 540) % 360) - 180);
      v.alt0 = clamp(v.alt0 + alt1 - alt2, -90, 90);
    }
  }
  dirty = true;
}

function wirePointer() {
  const c = $("sky"), ptrs = new Map();
  let moved = 0, pinch = null;
  c.addEventListener("pointerdown", (e) => {
    st.view.anim = null;                                 // a drag stops a pan in progress
    c.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, [e.clientX, e.clientY]);
    moved = 0;
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); }
    c.classList.add("dragging");
  });
  c.addEventListener("pointermove", (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const [x0, y0] = ptrs.get(e.pointerId);
    ptrs.set(e.pointerId, [e.clientX, e.clientY]);
    if (ptrs.size === 2 && pinch) {
      const [a, b] = [...ptrs.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      zoomBy(d / pinch, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
      pinch = d; moved += 10;
      return;
    }
    const dx = e.clientX - x0, dy = e.clientY - y0;
    moved += Math.abs(dx) + Math.abs(dy);
    if (moved > 3) panBy(dx, dy);
  });
  const up = (e) => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.delete(e.pointerId);
    if (ptrs.size < 2) pinch = null;
    c.classList.remove("dragging");
    if (moved <= 3 && e.type === "pointerup") pick(e.clientX, e.clientY);
  };
  c.addEventListener("pointerup", up);
  c.addEventListener("pointercancel", up);
  c.addEventListener("wheel", (e) => { e.preventDefault(); zoomBy(Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY); }, { passive: false });
  c.addEventListener("dblclick", (e) => { const v = unproject(cam, e.clientX, e.clientY); if (v) lookAt(v); });
}

function pick(x, y) {
  let best = null, bd = Infinity;
  for (const h of hits) {
    const d = Math.hypot(h.x - x, h.y - y);
    if (d <= h.r && d < bd) { best = h; bd = d; }
  }
  select(best ? best.obj : null);
}

// ---------------------------------------------------------------- URL fragment

function readHash() {
  const raw = location.hash.slice(1);
  const q = new URLSearchParams(raw);
  if (raw === "kiosk" || q.has("kiosk")) document.body.classList.add("kiosk");
  if (q.get("t")) { const ms = Date.parse(q.get("t")); if (!Number.isNaN(ms)) { st.t = ms; st.live = false; st.playing = false; } }
  const bp = (q.get("bp") || "").split(",").map(Number), bf = q.get("bf") || "altaz";   // beam lon,lat in frame bf
  if (bp.length === 2 && bp.every(Number.isFinite) && BEAM_FRAMES[bf]) st.beam = { frame: bf, c: [A.mod360(bp[0]), clamp(bp[1], ...BEAM_FRAMES[bf].lat)] };
  if (["ground", "dome", "chart"].includes(q.get("v"))) st.view.kind = q.get("v");
  if (AIM[st.view.kind]) Object.assign(st.view, AIM[st.view.kind], { az0: beamAz() });
  if (q.get("proj") === "rect") st.view.proj = CAR;
  if (q.get("fr") === "gal") st.view.frame = "gal";
  const f = (q.get("f") || "").split("-").map(Number);
  if (f.length === 2 && f.every(Number.isFinite)) st.band = [clamp(Math.min(...f), 50, 350), clamp(Math.max(...f), 50, 350)];
  if (["off", "dish"].includes(q.get("beam"))) st.beamMode = q.get("beam");
  if (RELEASES.includes(q.get("aa"))) st.release = q.get("aa");
  for (const k of (q.get("on") || "").split(",")) if (k in st.layers) st.layers[k] = true;
  for (const k of (q.get("off") || "").split(",")) if (k in st.layers) st.layers[k] = false;
  const num = (k, lo, hi) => { const x = parseFloat(q.get(k)); return Number.isFinite(x) ? clamp(x, lo, hi) : null; };
  st.view.zoom = num("zoom", 0.6, 60);                  // null: the view's default, once the size is known
  st.view.az0 = num("az", 0, 360) ?? st.view.az0;
  st.view.alt0 = num("alt", -90, 90) ?? st.view.alt0;
  st.view.lon0 = num("lon", 0, 360);
  readHash.sel = q.get("sel");
  readHash.cut = q.has("cut") ? q.get("cut").split(",") : null;   // null: SkyGL's choice
}

function writeHash() {
  const q = new URLSearchParams();
  if (document.body.classList.contains("kiosk")) q.set("kiosk", "");
  if (!st.live) q.set("t", new Date(Math.round(st.t / 1000) * 1000).toISOString().replace(".000", ""));
  if (st.beam.frame !== "altaz") q.set("bf", st.beam.frame);
  q.set("bp", st.beam.c.map((x) => fmt(x, 2)).join(","));
  const v = st.view;
  q.set("v", v.kind);
  if (v.kind === "chart") { q.set("fr", v.frame); q.set("proj", v.proj === CAR ? "rect" : "moll"); q.set("lon", fmt(v.lon0, 1)); }
  else if (v.az0 !== aim(v.kind).az0 || v.alt0 !== aim(v.kind).alt0) { q.set("az", fmt(v.az0, 1)); q.set("alt", fmt(v.alt0, 1)); }
  if (Math.abs(v.zoom - defaultZoom(v.kind)) > 0.01) q.set("zoom", fmt(v.zoom, 2));
  if (st.selected && !["sun", "moon", "sat"].includes(st.selected.type)) q.set("sel", st.selected.name);
  q.set("f", `${st.band[0]}-${st.band[1]}`);
  q.set("beam", st.beamMode);
  if (st.release !== "aastar") q.set("aa", st.release);
  const on = LAYERS.filter(([k, , d]) => st.layers[k] && !d).map(([k]) => k);
  const off = LAYERS.filter(([k, , d]) => !st.layers[k] && d).map(([k]) => k);
  if (on.length) q.set("on", on.join(","));
  if (off.length) q.set("off", off.join(","));
  if (readHash.cut) q.set("cut", readHash.cut.join(","));
  const h = `#${q.toString().replace(/%2C/g, ",").replace(/%3A/g, ":").replace("kiosk=&", "kiosk&").replace(/kiosk=$/, "kiosk")}`;
  if (h !== location.hash) history.replaceState(null, "", h);
}

// ---------------------------------------------------------------- explain and credits

const STEPS = [
  ["The sky above SKA-Low", "You are standing on a 10 m mast at the centre of SKA-Low, at Inyarrimanha Ilgari Bundara, the CSIRO Murchison Radio-astronomy Observatory in Western Australia. Drag to look around, and scroll to zoom. Each station around you has 256 antennas on a steel ground plane. Under Array release, choose which stations to show: AA* (Mod), AA* or AA4. The terrain is real, but the scrub, the wildflowers and the clouds are made up."],
  ["The radio sky", "The colours in the sky show the radio sky at 408 MHz. The bright band is the Milky Way, which gives out most of the radio emission. The Radio sky slider makes it brighter or fainter. To see the radio sky on its own, turn off Landscape."],
  ["Catalogues", "The Catalogues section marks radio sources from GLEAM-X and 3CRR, supernova remnants, pulsars, the planets, and the Sun and the Moon. Select any object to see its details, or search for it by name. Pulsars flash at their own period, and the fastest show as a steady glow."],
  ["The station beam", "The ring shows where one station's beam has half its peak sensitivity. Its size depends on the observing frequency, which you set with the Frequency slider: at 150 MHz the beam is about 3° across. You can hold the beam at a fixed azimuth and altitude and let the sky drift through it. Or you can give an RA and Dec, or a Galactic l and b, and the beam will track that point as the sky turns. In the beam now lists what lies inside the ring."],
  ["Satellites", "The Satellites section shows Starlink, OneWeb, ORBCOMM and Meteor-M satellites, the crewed space stations and the brightest satellites. Select a satellite to see its details and its path across the sky, ten minutes back and ten minutes ahead. The orbits come from a snapshot of CelesTrak's data, so the positions are reliable only for about two weeks either side of it. A satellite in Earth's shadow is drawn fainter."],
  ["Radio sees in daylight", "During the day the stars fade, but the radio sky does not. Radio waves pass through the daylit atmosphere, and through clouds too. The Sun is still a very bright radio source. Use the time controls to watch a day go by."],
];
function wireExplain() {
  let i = 0;
  const show = () => {
    $("ex-title").textContent = STEPS[i][0];
    $("ex-body").textContent = STEPS[i][1];
    $("ex-count").textContent = `${i + 1} / ${STEPS.length}`;
    $("ex-prev").disabled = i === 0;
    $("ex-next").textContent = i === STEPS.length - 1 ? "Close" : "Next";
  };
  $("explain-btn").onclick = () => { i = 0; show(); $("explain").showModal(); };
  $("ex-prev").onclick = () => { i = Math.max(0, i - 1); show(); };
  $("ex-next").onclick = () => { if (i === STEPS.length - 1) $("explain").close(); else { i++; show(); } };
}

function credits() {
  const items = [
    "This page is a fork of chord-stellarium, the sky viewer for the CHORD observatory: https://github.com/chord-observatory/chord-stellarium",
    `Radio sky: ${skyMeta.map}, resampled from the HEALPix map (NSIDE ${skyMeta.nside}).`,
    `3CRR: ${cat.credits["3crr"]}.`,
    `GLEAM-X: ${cat.credits.gleamx}. The page shows sources of 4 Jy or more at about 200 MHz, from the 170–231 MHz image.`,
    `Supernova remnants: ${cat.credits.snrs}.`,
    `Pulsars: ${cat.credits.pulsars}.`,
    `Stars and constellations: ${cat.credits.stars}. The licence is below.`,
    ...(satSky ? [`Satellites: orbits from CelesTrak (https://celestrak.org/), fetched ${satSky.fetched.slice(0, 16).replace("T", " ")} UTC. They cover Starlink, OneWeb, ORBCOMM and Meteor-M, the crewed stations and the brightest satellites. Each satellite is drawn only within ${STALE_DAYS} days of its orbit's date.`,
      "Satellite positions: computed with SGP4 by satellite.js (https://github.com/shashwatak/satellite-js), under the MIT licence, Copyright (C) 2013 Shashwat Kandadai, UCSC Jack Baskin School of Engineering."] : []),
    ...(horizon.flat ? [] : [`Skyline and terrain: computed from ${horizon.source} (https://registry.opendata.aws/terrain-tiles/).`]),
    "The Moon's face: NASA's Scientific Visualization Studio, CGI Moon Kit, from the Lunar Reconnaissance Orbiter camera's mosaic (https://svs.gsfc.nasa.gov/4720).",
    "Positions of the Sun and the Moon: J. Meeus, Astronomical Algorithms, 2nd edition (1998), with IAU 1976 precession. They are checked against astropy.",
    "Planets: E. M. Standish, Keplerian Elements for Approximate Positions of the Major Planets (JPL), valid from 1800 to 2050. They agree with astropy to within 2′, and Jupiter and Saturn to within 10′.",
    "Daylight and twilight: a model of single scattering by air and aerosol, with ozone absorption, in a spherical atmosphere, plus an estimate of the higher orders. The coefficients come from E. Bruneton, A Qualitative and Quantitative Evaluation of 8 Clear Sky Models (2017).",
    "Landscape: the ground follows the real terrain, from the same SRTM data as the skyline. The detail, the mulga scrub, the wildflowers, the mist and the clouds are made up.",
    "SKA-Low stations: positions and rotations from SKAO's ska-ost-array-config (low_array_coords.dat). The AA* (Mod) and AA* station lists come from its version 5.0.0 (ECP-260072 and the Roll-Out Plan, revision 10). The page draws the stations within 2.5 km of the centre. The layout of the antennas within each station is made up.",
    "The beam is a model: a Gaussian main lobe for one SKA-Low station, about 462.5 / f(MHz) degrees across at half power. The real station beam has sidelobes, and it changes shape when it is steered away from the zenith. Neither effect is shown here.",
    `The catalogue was built on ${cat.generated}.`,
  ];
  $("credit-list").innerHTML = items.map((t) => `<li>${esc(t).replace(/(https:\/\/[^\s,]+)/g, '<a href="$1" rel="noopener">$1</a>')}</li>`).join("");
  $("d3c-license").textContent = cat.credits.d3_celestial_license;
}

// ---------------------------------------------------------------- start

async function main() {
  setFont(getComputedStyle(document.documentElement).getPropertyValue("--font").trim() || "system-ui");
  let img;
  try { img = await load(); } catch (err) { fail(`Could not load the sky data: ${err.message}`); return; }
  data = buildData();
  const dec0 = pointingDec(A.observer(st.t, site.site), site.default_pointing);
  st.beam = { frame: "altaz", c: [dec0 < site.site.lat ? 180 : 0, 90 - Math.abs(site.site.lat - dec0)] };   // on the meridian, at its transit
  st.band = site.default_band_mhz.slice();
  readHash();
  resize();
  try { gl = new SkyGL($("sky"), img, { alt: horizon.alt_deg, dist: horizon.flat ? null : horizon.dist_km }, readHash.cut); } catch (err) { fail(`This page needs WebGL. ${err.message}`); return; }
  const hint = $("hint").textContent;
  try { models = new Models($("fg")); } catch (err) { console.error(`The site's models: ${err.message}`); }
  gl.onStage = (s) => { $("hint").textContent = `Landscape: ${s}`; };
  gl.onReady = () => {                                  // the Landscape can be drawn
    dirty = true;
    const more = gl.moreTrees, ms = landProbe();
    if (more) setTimeout(() => more(ms), 300);            // the near trees, if this machine can take them
    $("hint").textContent = `Landscape ready: shaders ${(gl.compileMs / 1000).toFixed(1)} s, terrain ${(gl.bakeMs / 1000).toFixed(1)} s` +
      `${gl.treesMs ? `, near trees ${(gl.treesMs / 1000).toFixed(1)} s` : ""}, on ${gl.renderer()}`;
    clearTimeout(gl.onReady.timer);
    gl.onReady.timer = setTimeout(() => { $("hint").textContent = hint; }, 20000);
  };
  overlay = new Overlay($("ov"));
  wireControls();
  wirePointer();
  setPointing(st.beam.frame, ...st.beam.c);
  setBand(...st.band);
  setBeam(st.beamMode);
  setRelease(st.release);
  frame = computeFrame();
  setView(st.view.kind);
  if (st.view.kind !== "chart" && st.view.alt0 == null) st.view.alt0 = aim(st.view.kind).alt0;
  if (st.view.lon0 == null) { st.view.lon0 = 0; if (st.view.kind === "chart") lookAt(frame.boreJ2000); }
  syncTimeControls();
  window.addEventListener("resize", resize);
  render();
  if (readHash.sel && nameIndex.has(readHash.sel)) select(nameIndex.get(readHash.sel));
  panels();
  requestAnimationFrame(loop);
}

function fail(msg) {
  $("error").style.display = "grid";
  $("error").textContent = msg;
  $("panel").style.display = "none";
}

main();
