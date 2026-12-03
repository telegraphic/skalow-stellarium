#!/usr/bin/env python3
"""Build the observatory's catalog.json from public catalogues.

  python3 tools/build_catalog.py docs/catalog.json [--cache DIR]

Stdlib only, so it runs on chord-gateway.  It downloads:

- 3CRR (Laing, Riley & Longair 1983; the online catalogue kept by
  M. Hardcastle): name, J2000 radio position, 178 MHz flux, redshift,
  spectral index, FR class.
- The ATNF Pulsar Catalogue (Manchester et al. 2005), version PSRCAT_VERSION:
  pulsars north of Dec -40 with a measured 400 or 1400 MHz flux.
- d3-celestial (Olaf Frohn, BSD 3-clause): stars to magnitude 6 (from
  Hipparcos), their proper names, and the constellation lines and names.
- GLEAM-X DR2 (Ross et al. 2024; VizieR VIII/113): sources of at least
  GLEAMX_MIN_JY in the 170-231 MHz wide image (about 200 MHz), with the
  catalogue's power-law spectral index.  A source within MATCH_ARCMIN of a
  3CRR source is marked with its name; one on a site calibrator is
  left out (the page draws those from site.json).
  ponytail: no grouping of a radio galaxy's components; add it if one
  bright galaxy shows up as several dots.
- Green's catalogue of Galactic supernova remnants (2024 October
  version): position, size, type, 1 GHz flux and spectral index.

The hand-kept facts (site, array, pointings, calibrators, dumps) are in
site.json beside the page, not here; this file is regenerated, never
edited.  --cache keeps the downloads in DIR and reuses them.
"""

import argparse
import datetime
import html
import json
import math
import re
import sys
import urllib.parse
import urllib.request
from pathlib import Path

PSRCAT_VERSION = "2.9.0"
CRR_URL = "https://3crr.extragalactic.info/cgi/ascii?1,2,3,4,8,7,23,24"
PSRCAT_URL = "https://www.atnf.csiro.au/research/pulsar/psrcat/proc_form.php?" + urllib.parse.urlencode({
    "version": PSRCAT_VERSION, "JName": "JName", "Name": "Name", "RaJ": "RaJ", "DecJ": "DecJ",
    "P0": "P0", "DM": "DM", "S400": "S400", "S1400": "S1400", "Assoc": "Assoc",
    "startUserDefined": "true", "sort_attr": "jname", "sort_order": "asc",
    "condition": "DecJ > -40", "ephemeris": "short", "coords_unit": "raj/decj",
    "style": "Short csv without errors", "no_value": "*", "nohead": "nohead",
    "fsize": "3", "x_scale": "linear", "y_scale": "linear", "state": "query",
    "table_bottom.x": "0", "table_bottom.y": "0",
})
D3C = "https://raw.githubusercontent.com/ofrohn/d3-celestial/master/"
D3C_FILES = ["data/stars.6.json", "data/starnames.json", "data/constellations.json",
             "data/constellations.lines.json", "LICENSE"]
STAR_MAG_LIMIT = 6.0        # faintest star kept
STAR_NAME_MAG = 2.5         # proper names only for stars brighter than this

GLEAMX_MIN_JY = 4.0         # GLEAM-X sources kept, at about 200 MHz
GLEAMX_URLS = [f"https://{host}/viz-bin/asu-tsv?" + urllib.parse.urlencode({
    "-source": "VIII/113/catalog2", "-out.max": "unlimited", "-out": "GLEAM-X,RAJ2000,DEJ2000,Fintwide,alpha-SP",
    "Fintwide": f">={GLEAMX_MIN_JY}"}) for host in ("vizier.cds.unistra.fr", "vizier.cfa.harvard.edu")]
MATCH_ARCMIN = 3.0          # a GLEAM-X source this near a 3CRR source (or a calibrator) is it
GREEN_URL = "https://www.mrao.cam.ac.uk/surveys/snrs/snrs.data.html"

# The names every radio astronomer uses for these 3C sources.
ALIASES = {"3C 84": "Per A", "3C 218": "Hydra A", "3C 348": "Her A"}


def fetch(url, cache, name):
    if cache:
        path = Path(cache) / name
        if path.exists():
            return path.read_bytes()
    with urllib.request.urlopen(url, timeout=120) as r:
        data = r.read()
    if cache:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    return data


def sexa(text, hours):
    """Degrees from 'hh mm ss.s' / 'dd:mm:ss' (fields may be missing)."""
    parts = re.split(r"[ :]+", text.strip())
    sign = -1.0 if parts[0].startswith("-") else 1.0
    vals = [abs(float(p)) for p in parts]
    deg = vals[0] + (vals[1] / 60 if len(vals) > 1 else 0) + (vals[2] / 3600 if len(vals) > 2 else 0)
    return round(sign * deg * (15 if hours else 1), 5)


def num(text):
    text = text.strip()
    if text in ("", "*", "-"):
        return None
    try:
        return float(text)
    except ValueError:
        return None


def three_crr(raw):
    rows = []
    for line in raw.decode().splitlines()[2:]:
        f = line.split()
        if len(f) != 12:
            raise ValueError(f"3CRR: unexpected line {line!r}")
        name, z, s178, alpha, fr = f[0], num(f[2]), num(f[3]), num(f[4]), f[5]
        ra = sexa(" ".join(f[6:9]), True)
        dec = sexa(" ".join(f[9:12]), False)
        name = re.sub(r"^3C(\d)", r"3C \1", name)
        rows.append([name, ra, dec, s178, z, alpha, fr])
    return {"cols": ["name", "ra", "dec", "s178_jy", "z", "alpha", "fr"], "rows": rows}


def pulsars(raw):
    text = raw.decode(errors="replace")
    body = text[text.index("<pre>") + 5:text.index("</pre>")]
    rows = []
    for line in body.splitlines():
        f = line.split(";")
        if len(f) < 11:
            continue
        _, jname, name, raj, decj, p0, dm, s400, s1400, assoc = f[:10]
        p0, s400, s1400 = num(p0), num(s400), num(s1400)
        if p0 is None or (s400 is None and s1400 is None):
            continue
        # Only the supernova-remnant and globular-cluster associations: the
        # others (gamma-ray, X-ray counterparts) come truncated in this style.
        assoc = ",".join(a.split("[")[0] for a in assoc.split(",")
                         if a.startswith(("SNR:", "GC:")))
        rows.append([name.strip(), jname.strip(), sexa(raj, True), sexa(decj, False),
                     p0, num(dm), s400, s1400, assoc])
    return {"cols": ["name", "jname", "ra", "dec", "p0_s", "dm", "s400_mjy", "s1400_mjy", "assoc"],
            "rows": rows}


def ra360(lon):
    return round(lon % 360.0, 4)


def stars(raw_stars, raw_names):
    names = json.loads(raw_names)
    rows = []
    for f in json.loads(raw_stars)["features"]:
        mag = f["properties"]["mag"]
        if mag > STAR_MAG_LIMIT:
            continue
        lon, lat = f["geometry"]["coordinates"]
        bv = num(str(f["properties"].get("bv", "")))
        n = names.get(str(f["id"]), {})
        name = n.get("name", "") if mag < STAR_NAME_MAG else ""
        rows.append([ra360(lon), round(lat, 4), mag, bv, name])
    rows.sort(key=lambda r: r[2])
    return {"cols": ["ra", "dec", "mag", "bv", "name"], "rows": rows}


def constellations(raw_names, raw_lines):
    names = [[f["id"], f["properties"]["name"], ra360(f["geometry"]["coordinates"][0]),
              f["geometry"]["coordinates"][1]] for f in json.loads(raw_names)["features"]]
    lines = []
    for f in json.loads(raw_lines)["features"]:
        for seg in f["geometry"]["coordinates"]:
            lines.append([v for lon, lat in seg for v in (ra360(lon), round(lat, 4))])
    return {"names": names, "lines": lines}


def unit(ra, dec):
    r, d = math.radians(ra), math.radians(dec)
    return (math.cos(d) * math.cos(r), math.cos(d) * math.sin(r), math.sin(d))


def sep_arcmin(a, b):
    c = max(-1.0, min(1.0, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))
    return math.degrees(math.acos(c)) * 60


def fetch_first(urls, cache, name, ok):
    """The first answer *ok* accepts, trying each mirror in turn (VizieR's
    servers come and go); cached under *name* once accepted."""
    if cache and (Path(cache) / name).exists():
        return (Path(cache) / name).read_bytes()
    for url in urls:
        try:
            with urllib.request.urlopen(url, timeout=300) as r:
                data = r.read()
        except OSError as e:
            print(f"{url}: {e}", file=sys.stderr)
            continue
        if ok(data):
            if cache:
                Path(cache).mkdir(parents=True, exist_ok=True)
                (Path(cache) / name).write_bytes(data)
            return data
        print(f"{url}: no data in the answer", file=sys.stderr)
    raise OSError(f"no mirror answered for {name}")


def gleamx_bright(raw, crr, calibrators):
    """GLEAM-X sources at GLEAMX_MIN_JY or more.  Rows: name, ra, dec,
    S200 (Jy), alpha (S ~ f^alpha, or None), 3CRR name or ""."""
    crr_units = [(r[0], unit(r[1], r[2])) for r in crr["rows"]]
    cal_units = [unit(c["ra"], c["dec"]) for c in calibrators]
    rows = []
    for line in raw.decode(errors="replace").splitlines():
        f = line.split("\t")
        if len(f) < 5 or not re.match(r"\s*(GLEAM-X )?J\d", f[0]):
            continue
        ra, dec, s200 = float(f[1]), float(f[2]), float(f[3])
        c = unit(ra, dec)
        if s200 < GLEAMX_MIN_JY or any(sep_arcmin(c, u) <= MATCH_ARCMIN for u in cal_units):
            continue
        near = [(sep_arcmin(c, u), name) for name, u in crr_units if sep_arcmin(c, u) <= MATCH_ARCMIN]
        rows.append([f[0].strip().removeprefix("GLEAM-X "), round(ra, 4), round(dec, 4),
                     round(s200, 2), round(num(f[4]), 2) if num(f[4]) is not None else None, min(near)[1] if near else ""])
    rows.sort(key=lambda r: -r[3])
    return {"cols": ["name", "ra", "dec", "s200_jy", "alpha", "crr"], "rows": rows}


def green_snrs(raw):
    """Green's table: rows name (Gl+b), other names, ra, dec, size a and b
    (arcmin), type, 1 GHz flux (Jy) and spectral index (S ~ f^alpha); a
    value Green marks uncertain keeps its number, '?' alone is None."""
    text = raw.decode("utf-8", errors="replace")
    body = html.unescape(re.sub(r"<[^>]+>", "", text[text.index("<PRE>") + 5:text.index("</PRE>")]))
    pat = re.compile(r"\s*(\d+\.\d)\s+([+-]\d+\.\d)\s+(\d\d \d\d \d\d)\s+([+-]\d\d \d\d)\s+(\S+)\s+(\S+)"
                     r"\s+(\S+)\s+(\S+)\s*(.*)$")
    rows = []
    for line in body.splitlines():
        m = pat.match(line)
        if not m:
            continue
        l, b, ra, dec, size, kind, flux, index, other = m.groups()
        sizes = [num(x.rstrip("?")) for x in size.split("x")]
        if None in sizes:
            continue
        idx = num(index.rstrip("?"))
        rows.append([f"G{l}{b}", other.strip(" ,"), sexa(ra, True), sexa(dec, False), sizes[0], sizes[-1],
                     kind.rstrip("?"), num(flux.rstrip("?")), -idx if idx is not None else None])
    return {"cols": ["name", "other", "ra", "dec", "size_a_arcmin", "size_b_arcmin", "type",
                     "s1000_jy", "alpha"], "rows": rows}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("out")
    ap.add_argument("--cache")
    a = ap.parse_args(argv)
    d3c = {p: fetch(D3C + p, a.cache, "d3c-" + p.replace("/", "-")) for p in D3C_FILES}
    site = json.loads((Path(a.out).parent / "site.json").read_text())
    crr = three_crr(fetch(CRR_URL, a.cache, "3crr.txt"))
    gleamx_raw = fetch_first(GLEAMX_URLS, a.cache, "gleamx.tsv", lambda d: len(gleamx_bright(d, {"rows": []}, [])["rows"]) > 50)
    cat = {
        "generated": datetime.date.today().isoformat(),
        "sources_3crr": crr,
        "sources_gleamx": gleamx_bright(gleamx_raw, crr, site["calibrators"]),
        "snrs": green_snrs(fetch(GREEN_URL, a.cache, "green.html")),
        "pulsars": pulsars(fetch(PSRCAT_URL, a.cache, "psrcat.html")),
        "stars": stars(d3c["data/stars.6.json"], d3c["data/starnames.json"]),
        "constellations": constellations(d3c["data/constellations.json"],
                                         d3c["data/constellations.lines.json"]),
        "credits": {
            "3crr": "Laing, Riley & Longair 1983, MNRAS 204, 151; online 3CRR catalogue, "
                    "https://3crr.extragalactic.info/",
            "pulsars": f"ATNF Pulsar Catalogue v{PSRCAT_VERSION}, Manchester et al. 2005, AJ 129, 1993, "
                       "https://www.atnf.csiro.au/research/pulsar/psrcat/",
            "stars": "d3-celestial data (Hipparcos stars, constellation lines and names), "
                     "https://github.com/ofrohn/d3-celestial",
            "gleamx": "GLEAM-X DR2, Ross et al. 2024, PASA (VizieR VIII/113)",
            "snrs": "D. A. Green, A catalogue of Galactic supernova remnants (2024 October version), "
                    "https://www.mrao.cam.ac.uk/surveys/snrs/",
            "d3_celestial_license": d3c["LICENSE"].decode(),
        },
    }
    with open(a.out, "w") as f:
        json.dump(cat, f, separators=(",", ":"), ensure_ascii=False)
        f.write("\n")
    for k in ("sources_3crr", "sources_gleamx", "snrs", "pulsars", "stars"):
        print(f"{k}: {len(cat[k]['rows'])}", file=sys.stderr)
    print(f"constellation lines: {len(cat['constellations']['lines'])}", file=sys.stderr)


if __name__ == "__main__":
    main()
