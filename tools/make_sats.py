#!/usr/bin/env python3
"""Snapshot satellite orbits from CelesTrak into docs/sats.json.

  python3 tools/make_sats.py [docs/sats.json]

Run by hand only: nothing automated (no Action, no cron, not the page)
ever connects to CelesTrak.  CelesTrak takes new data every 2 hours; a
repeat download of a group from one IP within that window gets HTTP
403, and 50 errors in 2 hours put the IP in its firewall.  So this
script:
- keeps each group's download in tools/sats_cache/ (git-ignored) and
  reuses one less than 2 h old instead of asking again,
- asks for each other group once, as OMM CSV (CelesTrak is retiring TLEs),
  so a run makes at most 6 requests and at most 6 errors,
- on an error prints CelesTrak's message and goes on to the next group
  (each group is limited on its own), and writes docs/sats.json only
  when every group is in hand; run it again later for the rest.

Each satellite gets one class, the first that matches in GROUPS order:
  rfi137         transmits at 137 MHz, in the SKA-Low band
                 (ORBCOMM; Meteor-M from the weather group)
  station        crewed stations
  bright         the brightest satellites (CelesTrak's "visual")
  constellation  Starlink and OneWeb
Stdlib only.
"""

import argparse
import csv
import datetime
import io
import json
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

URL = "https://celestrak.org/NORAD/elements/gp.php?GROUP={}&FORMAT=csv"
# (group, class, name filter or None), in class precedence order.
GROUPS = [
    ("orbcomm", "rfi137", None),
    ("weather", "rfi137", re.compile(r"^METEOR")),   # LRPT at 137 MHz; NOAA 15/18/19 (APT) retired in 2025
    ("stations", "station", None),
    ("visual", "bright", None),
    ("starlink", "constellation", None),
    ("oneweb", "constellation", None),
]
MIN_GAP = datetime.timedelta(hours=2)
CACHE = Path(__file__).parent / "sats_cache"
# The OMM fields SGP4 needs, in the order written per row after name, id, class.
FIELDS = ["EPOCH", "MEAN_MOTION", "ECCENTRICITY", "INCLINATION", "RA_OF_ASC_NODE",
          "ARG_OF_PERICENTER", "MEAN_ANOMALY", "BSTAR", "MEAN_MOTION_DOT", "MEAN_MOTION_DDOT"]


def fetch(group, now):
    """The group's CSV and when it was fetched: from the cache if under 2 h
    old, else from CelesTrak (and cached).  None, with the reason printed,
    if CelesTrak did not answer 200."""
    f = CACHE / f"{group}.csv"
    if f.exists():
        at = datetime.datetime.fromtimestamp(f.stat().st_mtime, datetime.timezone.utc)
        if now - at < MIN_GAP:
            print(f"{group}: cached at {at:%H:%M} UTC", file=sys.stderr)
            return f.read_text(), at
    req = urllib.request.Request(URL.format(group), headers={"User-Agent": "skalow-stellarium make_sats.py"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            text = r.read().decode()
    except urllib.error.HTTPError as e:
        print(f"{group}: HTTP {e.code}: {' '.join(e.read().decode(errors='replace').split())}", file=sys.stderr)
        return None, None
    except urllib.error.URLError as e:
        print(f"{group}: {e.reason}", file=sys.stderr)
        return None, None
    if not text.startswith("OBJECT_NAME,"):            # a 200 that is not the CSV: do not cache it
        print(f"{group}: unexpected answer: {text[:200]!r}", file=sys.stderr)
        return None, None
    CACHE.mkdir(exist_ok=True)
    f.write_text(text)
    print(f"{group}: downloaded", file=sys.stderr)
    return text, now


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("out", nargs="?", default=Path(__file__).parent.parent / "docs" / "sats.json", type=Path)
    a = ap.parse_args()

    now = datetime.datetime.now(datetime.timezone.utc)
    got = {g: fetch(g, now) for g, _, _ in GROUPS}
    missing = [g for g, (text, _) in got.items() if text is None]
    if missing:
        sys.exit(f"Not written: no data yet for {', '.join(missing)}. The rest is cached in {CACHE}; "
                 "run again once CelesTrak's message says the wait is over (2 h after the last download).")

    seen, rows, counts = set(), [], {}
    for group, cls, keep in GROUPS:
        n = 0
        for r in csv.DictReader(io.StringIO(got[group][0])):
            sid = int(r["NORAD_CAT_ID"])
            if sid in seen or (keep and not keep.match(r["OBJECT_NAME"])):
                continue
            seen.add(sid)
            rows.append([r["OBJECT_NAME"].strip(), sid, cls, r["EPOCH"]] + [float(r[f]) for f in FIELDS[1:]])
            n += 1
        counts[group] = n
        print(f"{group}: {n}", file=sys.stderr)

    a.out.write_text(json.dumps({
        "fetched": min(at for _, at in got.values()).isoformat(timespec="seconds"),   # the oldest group's
        "source": "CelesTrak GP data (OMM), https://celestrak.org/",
        "counts": counts,
        "cols": ["name", "norad", "class"] + FIELDS,
        "sats": rows,
    }, separators=(",", ":")))
    print(f"wrote {a.out}: {len(rows)} satellites", file=sys.stderr)


if __name__ == "__main__":
    main()
