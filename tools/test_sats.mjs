// Check docs/sats.js against SatChecker (IAU CPS, https://satchecker.cps.iau.org).
//
//   node tools/test_sats.mjs
//
// For a few satellites in docs/sats.json, at the snapshot's fetch time,
// compares the page's alt/az from the site with SatChecker's.  SatChecker
// propagates its own copy of the orbits (Space-Track's), which can be a few
// hours apart from CelesTrak's, so the tolerance is 0.2 deg (about 2 km at
// 600 km).  Makes one request per satellite to SatChecker, none to CelesTrak.
// Exits 1 on a failure.

import { readFileSync } from "node:fs";
import * as A from "../docs/astro.js";
import { loadSats, place } from "../docs/sats.js";

const TOL_DEG = 0.2;
const docs = new URL("../docs/", import.meta.url);
const site = JSON.parse(readFileSync(new URL("site.json", docs))).site;
const snap = JSON.parse(readFileSync(new URL("sats.json", docs)));
const sats = loadSats(snap);
const ms = Date.parse(snap.fetched), jd = ms / 864e5 + 2440587.5;
const ob = A.observer(ms, site), sun = A.sun(ob);

// The ISS, the first Meteor-M and the first Starlink or OneWeb in the snapshot.
const pick = [25544, sats.find((s) => s.name.startsWith("METEOR")).norad, sats.find((s) => s.cls === "constellation").norad];
let failed = 0;
for (const id of pick) {
  const s = sats.find((q) => q.norad === id);
  if (!s) { console.log(`skip ${id}: not in the snapshot`); continue; }
  const url = `https://satchecker.cps.iau.org/ephemeris/catalog-number/?catalog=${id}&latitude=${site.lat}`
    + `&longitude=${site.lon}&elevation=${site.height_m}&julian_date=${jd}&min_altitude=-90`;
  const r = await fetch(url);
  if (!r.ok) { console.log(`FAIL ${s.name}: SatChecker HTTP ${r.status}`); failed++; continue; }
  const j = await r.json(), row = Object.fromEntries(j.fields.map((f, i) => [f, j.data[0][i]]));
  const mine = place(s, ms, ob, sun.j2000);
  const off = A.sepDeg(A.enuFromAltaz(mine.az, mine.alt), A.enuFromAltaz(row.azimuth_deg, row.altitude_deg));
  if (off > TOL_DEG) failed++;
  console.log(`${off <= TOL_DEG ? "ok  " : "FAIL"} ${s.name.padEnd(20)} page alt ${mine.alt.toFixed(2)} az ${mine.az.toFixed(2)}`
    + ` | SatChecker alt ${row.altitude_deg.toFixed(2)} az ${row.azimuth_deg.toFixed(2)} | off ${off.toFixed(3)} deg`
    + ` (its orbit from ${row.tle_date})`);
}
console.log(failed ? `${failed} failed` : `all within ${TOL_DEG} deg`);
process.exit(failed ? 1 : 0);
