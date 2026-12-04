// Satellites: CelesTrak orbits (sats.json, from tools/make_sats.py)
// propagated with SGP4 (satellite.js) to where they stand from the site.

import { json2satrec, sgp4, gstime, eciToEcf, ecfToLookAngles } from "./vendor/satellite.js";
import { DEG, apply, enuFromAltaz, dot } from "./astro.js";

export const STALE_DAYS = 14;            // orbits older (or newer) than this are not drawn
const R_EARTH_KM = 6378.137;
const CULL_MS = 2000;                    // wall time between full passes
const CULL_SIM_MS = 60000;               // or sim time: a rising satellite is drawn within a minute
const CULL_ALT_DEG = -2;                 // kept by a full pass: just below the horizon, to rise in

/** The snapshot's rows as records: { name, norad, cls, epochMs, rec }. */
export function loadSats(json) {
  const c = Object.fromEntries(json.cols.map((k, i) => [k, i]));
  return json.sats.map((r) => {
    const omm = Object.fromEntries(json.cols.map((k, i) => [k, r[i]]));
    omm.NORAD_CAT_ID = r[c.norad];
    return { name: r[c.name], norad: r[c.norad], cls: r[c.class], epochMs: Date.parse(`${r[c.EPOCH]}Z`), rec: json2satrec(omm) };
  });
}

const siteGd = (site) => ({ longitude: site.lon * DEG, latitude: site.lat * DEG, height: (site.height_m || 0) / 1000 });

/** Where satellite s stands at ms from the observer ob (astro.observer),
 *  or null if it cannot be propagated or its orbit is stale. */
export function place(s, ms, ob, sunJ2000, gd = siteGd(ob.site), gmst = gstime(new Date(ms))) {
  if (Math.abs(ms - s.epochMs) > STALE_DAYS * 864e5) return null;
  const pv = sgp4(s.rec, (ms - s.epochMs) / 60000);
  const p = pv && pv.position;
  if (!p || s.rec.error) return null;
  const look = ecfToLookAngles(gd, eciToEcf(p, gmst));
  const az = look.azimuth / DEG, alt = look.elevation / DEG;
  // Earth's shadow as a cylinder; TEME is close enough to J2000 for this.
  const r = [p.x, p.y, p.z], along = dot(r, sunJ2000);
  const lit = along > 0 || Math.hypot(...r.map((x, k) => x - along * sunJ2000[k])) > R_EARTH_KM;
  return { name: s.name, norad: s.norad, cls: s.cls, epochMs: s.epochMs, alt, az, rangeKm: look.rangeSat, lit,
    j2000: apply(ob.fromEnu, enuFromAltaz(az, alt)) };
}

/** A cache of which satellites are near the sky, so a frame propagates only those. */
export class SatSky {
  constructor(sats, fetched) { this.sats = sats; this.fetched = fetched; this.near = []; this.wall = -Infinity; this.sim = NaN; }

  /** The satellites above the horizon at ms, with obj for picking. */
  at(ms, ob, sunJ2000) {
    const gd = siteGd(ob.site);
    const gmst = gstime(new Date(ms)), now = performance.now();
    // ponytail: one coarse cull of all ~12k every 2 s (or 60 s of sim time); a worker if fast-forward stutters.
    if (now - this.wall > CULL_MS || !(Math.abs(ms - this.sim) < CULL_SIM_MS)) {
      this.wall = now; this.sim = ms;
      this.near = this.sats.filter((s) => { const q = place(s, ms, ob, sunJ2000, gd, gmst); return q && q.alt > CULL_ALT_DEG; });
    }
    const out = [];
    for (const s of this.near) {
      const q = place(s, ms, ob, sunJ2000, gd, gmst);
      if (q && q.alt > 0) out.push({ ...q, obj: { type: "sat", name: q.name, v: q.j2000, norad: q.norad, cls: q.cls, epochMs: q.epochMs } });
    }
    return out;
  }

  /** Whether any orbit is usable at ms (the layer's note uses it). */
  usable(ms) { return this.sats.some((s) => Math.abs(ms - s.epochMs) <= STALE_DAYS * 864e5); }
}
