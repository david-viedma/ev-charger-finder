#!/usr/bin/env python3
"""Fetch Spain's public EV charging points (DGT NAP / MITECO, DATEX II v3) and
write a compact JSON file for the static frontend.

Standard library only. Exits non-zero (and leaves any existing output file
untouched) on any fetch, parse or validation failure.

Usage:
    python scripts/fetch_chargers.py [--out data/chargers.json] [--input electrolineras.xml]
"""

import argparse
import datetime as dt
import io
import json
import os
import re
import ssl
import sys
import tempfile
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

SOURCES = [
    "https://nap.dgt.es/datex2/v3/miterd/EnergyInfrastructureTablePublication/electrolineras.xml",
]
USER_AGENT = "ev-charger-finder/1.0 (static site data job)"
TIMEOUT_S = 180
RETRIES_PER_SOURCE = 3
MAX_BYTES = 300 * 1024 * 1024  # the feed is ~84 MB; refuse anything absurdly large

MIN_SITES = 9_700              # ~80% of the 12,178 sites published in Dec 2026
MAX_BAD_ROW_RATIO = 0.05       # refuse if more than 5% of sites fail to parse

# Rough bounding box covering mainland Spain, Balearics, Canaries, Ceuta, Melilla.
LAT_RANGE = (27.0, 44.5)
LON_RANGE = (-18.5, 4.6)
KW_RANGE = (1.0, 1000.0)       # per-connector sanity bounds; outside = ignored

XSI_TYPE = "{http://www.w3.org/2001/XMLSchema-instance}type"
PUBLICATION_TYPE = "EnergyInfrastructureTablePublication"

# DATEX II connectorType -> short code used by the frontend.
CONNECTORS = {
    "iec62196T2COMBO": "CCS2",
    "iec62196T2": "T2",
    "chademo": "CHAdeMO",
    "domesticF": "Schuko",
    "iec62196T1": "T1",
    "iec62196T1COMBO": "CCS1",
    "iec62196T3A": "T3",
    "iec62196T3C": "T3",
    "iec60309x2single16": "CEE",
    "iec60309x2single32": "CEE",
    "iec60309x2single64": "CEE",
    "iec60309x2three16": "CEE",
    "iec60309x2three32": "CEE",
    "iec60309x2three64": "CEE",
}

# DATEX II authenticationAndIdentificationMethods -> payment tag.
PAYMENT = {
    "apps": "app",
    "rfid": "rfid",
    "nfc": "nfc",
    "creditCard": "tarjeta",
    "debitCard": "tarjeta",
    "pinpad": "tarjeta",
}

# DATEX II typeOfSite -> frontend code ("other"/missing is left out).
SITE_TYPES = {"onstreet": "street", "openSpace": "open", "inBuilding": "indoor"}

# Operator legal names -> brand names, for the larger networks. Keys are the
# casefolded name after clean_text(). Anything else goes through tidy_operator().
OPERATOR_ALIASES = {
    "endesa x way, s.l.": "Endesa X",
    "iberdrola clientes s.a.u": "Iberdrola",
    "repsol soluciones energéticas sa": "Repsol",
    "etecnic movilidad electrica, srl": "Etecnic",
    "edp clientes sau": "EDP",
    "eranovum e-mobility, s.l.": "Eranovum",
    "wenea services spain, s.l.": "Wenea",
    "wenea emobility services s.l.": "Wenea",
    "totalenergies charging services españa, slu": "TotalEnergies",
    "fenie energia, sa": "Fenie Energía",
    "plenoil, s.l.": "Plenoil",
    "plenoil canarias, s.l.u.": "Plenoil",
    "barcelona de serveis municipals, sa": "B:SM (Barcelona)",
    "punto recargas sl": "Punto Recargas",
    "acciona recarga": "Acciona",
    "emaya, s.a.": "EMAYA (Palma)",
    "galp energía españa, s.a.u.": "Galp",
    "(zunder) grupo easychargar sa": "Zunder",
    "tesla spain slu": "Tesla",
    "qwello españa sl": "Qwello",
    "bonpreu, s.a.u.": "Bonpreu",
    "cepsa comercial petróleo,s.a.u.": "Cepsa",
    "centros comerciales carrefour sa": "Carrefour",
    "ionity gmbh sucursal en españa": "IONITY",
    "allego spain s.l.u": "Allego",
    "prio recharge sl.": "Prio",
    "atlante iberia s.l.": "Atlante",
    "the f charging espana s.l.u.": "The F Charging",
    "emovili fast, s.l.": "Emovili",
}

LEGAL_SUFFIX = re.compile(
    r"[\s,]+(s\.?\s?l\.?\s?u\.?|s\.?\s?a\.?\s?u\.?|s\.?\s?l\.?|s\.?\s?a\.?|s\.?\s?r\.?\s?l\.?"
    r"|s\.?\s?c\.?\s?c\.?\s?l\.?|s\.?\s?l\.?\s?l\.?|s\.?\s?coop\.?|gmbh|ltd\.?|b\.?v\.?)$",
    re.IGNORECASE,
)
LOWER_WORDS = {"de", "del", "la", "las", "el", "los", "y", "i", "en", "d'", "e"}

# "Palmas, Las" -> "Las Palmas"; "Hospitalet de Llobregat, L'" -> "L'Hospitalet de Llobregat".
ARTICLE_SUFFIX = re.compile(
    r"^(?P<base>[^,/]+), (?P<art>el|la|los|las|lo|les|els|es|sa|ses|a|o|as|os|illes|l')$",
    re.IGNORECASE,
)

DAYS = ["Lunes", "Martes", "Miercoles", "Jueves", "Viernes", "Sabado", "Domingo"]
DAY_ABBR = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"]
DAY_RE = re.compile(r"\b(Lunes|Martes|Mi[eé]rcoles|Jueves|Viernes|S[aá]bado|Domingo)\b", re.IGNORECASE)
RANGE_RE = re.compile(r"\(\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*\)")


class DataError(Exception):
    pass


def log(msg):
    print(msg, file=sys.stderr, flush=True)


# --------------------------------------------------------------------------- fetch

def read_capped(resp, limit=MAX_BYTES):
    """Read the response body, refusing more than `limit` bytes (checked against
    Content-Length up front, and while streaming since that header can lie or be
    missing with chunked encoding)."""
    declared = resp.headers.get("Content-Length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise DataError(f"response too large ({int(declared):,} bytes > {limit:,})")
    chunks, total = [], 0
    while True:
        chunk = resp.read(1 << 20)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise DataError(f"response too large (> {limit:,} bytes)")
        chunks.append(chunk)
    return b"".join(chunks)


def fetch_raw():
    """Return the raw XML bytes. nap.dgt.es works with Python's default TLS
    settings (no cipher tweak needed); verification stays fully enabled."""
    errors = []
    ctx = ssl.create_default_context()
    for url in SOURCES:
        for attempt in range(1, RETRIES_PER_SOURCE + 1):
            try:
                log(f"GET {url} (attempt {attempt})")
                req = urllib.request.Request(
                    url, headers={"Accept": "application/xml, text/xml", "User-Agent": USER_AGENT}
                )
                with urllib.request.urlopen(req, timeout=TIMEOUT_S, context=ctx) as resp:
                    if resp.status != 200:
                        raise DataError(f"HTTP {resp.status}")
                    ctype = resp.headers.get("Content-Type", "")
                    if "xml" not in ctype:
                        raise DataError(f"unexpected Content-Type {ctype!r}")
                    body = read_capped(resp)
                log(f"  got {len(body):,} bytes")
                return body
            except (urllib.error.URLError, TimeoutError, OSError, DataError) as e:
                errors.append(f"{url} #{attempt}: {e}")
                log(f"  failed: {e}")
                if attempt < RETRIES_PER_SOURCE:
                    time.sleep(5 * attempt)
    raise DataError("all sources failed:\n  " + "\n  ".join(errors))


# --------------------------------------------------------------------------- parse

def ln(tag):
    """Local name of a namespaced tag."""
    return tag.rsplit("}", 1)[-1]


def clean_text(s):
    return " ".join((s or "").split()).strip(" ,")


def first_value(el):
    """Text of the first non-empty com:value below el (DATEX multilingual string)."""
    if el is None:
        return ""
    for v in el.iter():
        if ln(v.tag) == "value" and v.text and v.text.strip():
            return clean_text(v.text)
    return ""


def child(el, name):
    for c in el:
        if ln(c.tag) == name:
            return c
    return None


def children(el, name):
    return [c for c in el if ln(c.tag) == name]


def fix_article(name):
    m = ARTICLE_SUFFIX.match(name)
    if not m:
        return name
    art = m.group("art")
    art = art[0].upper() + art[1:]
    sep = "" if art.endswith("'") else " "
    return f"{art}{sep}{m.group('base')}"


def tidy_operator(name):
    alias = OPERATOR_ALIASES.get(name.casefold())
    if alias:
        return alias
    prev = None
    while prev != name:
        prev = name
        name = LEGAL_SUFFIX.sub("", name).strip(" ,.")
    letters = [c for c in name if c.isalpha()]
    if letters and all(c.isupper() for c in letters):   # SHOUTING -> Title Case
        words = name.lower().split()
        name = " ".join(w if (i and w in LOWER_WORDS) else w[:1].upper() + w[1:]
                        for i, w in enumerate(words))
    return name


ALL_DAY = {("00:00", "23:59"), ("00:00", "24:00"), ("00:00", "00:00")}


def fmt_ranges(ranges):
    if any(r in ALL_DAY for r in ranges):
        return "24 h"
    return ", ".join(f"{a}–{b}" for a, b in sorted(ranges))


def tidy_hours(label):
    """'Martes (08:30 - 17:30) Lunes (08:30 - 17:30) ...' -> 'Lun–Mar 08:30–17:30'.
    A day may carry several ranges: 'Lunes (09:00 - 23:59) (00:00 - 01:30)'.
    Unrecognised text is returned cleaned; empty stays empty."""
    label = clean_text(label)
    if not label:
        return ""
    pieces = DAY_RE.split(label)        # ['', day, ranges, day, ranges, ...]
    if len(pieces) < 3 or pieces[0].strip():
        return label                    # unknown format: show as-is
    per_day = {}
    day_names = [d.lower() for d in DAYS]
    for day, seg in zip(pieces[1::2], pieces[2::2]):
        ranges = RANGE_RE.findall(seg)
        if not ranges or RANGE_RE.sub("", seg).strip():
            return label
        idx = day_names.index(day.lower().replace("é", "e").replace("á", "a"))
        for a, b in ranges:
            r = (a.zfill(5), b.zfill(5))
            if r not in per_day.setdefault(idx, []):
                per_day[idx].append(r)
    desc = {i: fmt_ranges(r) for i, r in per_day.items()}
    if len(desc) == 7 and set(desc.values()) == {"24 h"}:
        return "24 h"
    parts, i = [], 0
    while i < 7:
        if i not in desc:
            i += 1
            continue
        j = i
        while j + 1 < 7 and desc.get(j + 1) == desc[i]:
            j += 1
        days = DAY_ABBR[i] if i == j else f"{DAY_ABBR[i]}–{DAY_ABBR[j]}"
        parts.append(f"{days} {desc[i]}")
        i = j + 1
    return " · ".join(parts)


def parse_address(site):
    """Address lines come as 'Dirección: ...', 'Municipio: ...', 'Provincia: ...'."""
    fields = {}
    for el in site.iter():
        if ln(el.tag) == "addressLine":
            v = first_value(el)
            key, sep, rest = v.partition(":")
            if sep:
                fields[key.strip().casefold()] = clean_text(rest)
    return (
        fields.get("dirección", ""),
        fix_article(fields.get("municipio", "")),
        fix_article(fields.get("provincia", "")),
    )


def kw_value(watts_text):
    kw = float(watts_text) / 1000.0
    if not (KW_RANGE[0] <= kw <= KW_RANGE[1]):
        raise ValueError(f"power {kw} kW out of range")
    kw = round(kw, 1)
    return int(kw) if kw == int(kw) else kw


def parse_site(site, stats):
    """Return one flat record, or None if the site is unusable (counted in stats)."""
    sid = (site.get("id") or "").strip()
    lat = lon = None
    for el in site.iter():
        n = ln(el.tag)
        if n == "latitude":
            lat = float(el.text)
        elif n == "longitude":
            lon = float(el.text)
    if lat is None or lon is None:
        stats["missing:coords"] += 1
        raise ValueError("no coordinates")
    if not (LAT_RANGE[0] <= lat <= LAT_RANGE[1] and LON_RANGE[0] <= lon <= LON_RANGE[1]):
        stats["bad_coords"] += 1
        return None

    op_raw = first_value(child(site, "operator"))
    if not op_raw:
        stats["missing:operator"] += 1
    address, town, province = parse_address(site)
    if not town:
        stats["missing:town"] += 1

    hours_el = child(site, "operatingHours")
    label = child(hours_el, "label") if hours_el is not None else None
    type_el = child(site, "typeOfSite")

    con, pay, points, bad_power = {}, set(), 0, 0
    groups = {}   # connector signature of a charge point -> how many points share it
    for st in children(site, "energyInfrastructureStation"):
        for m in children(st, "authenticationAndIdentificationMethods"):
            if (m.text or "").strip() in PAYMENT:
                pay.add(PAYMENT[m.text.strip()])
        for rp in children(st, "refillPoint"):
            points += 1
            pcon = {}
            for c in children(rp, "connector"):
                ctype = child(c, "connectorType")
                power = child(c, "maxPowerAtSocket")
                if ctype is None or power is None:
                    stats["missing:connector_fields"] += 1
                    continue
                try:
                    kw = kw_value(power.text)
                except (TypeError, ValueError):
                    bad_power += 1
                    continue
                code = CONNECTORS.get((ctype.text or "").strip(), "Otro")
                con[code] = max(con.get(code, 0), kw)
                pcon[code] = max(pcon.get(code, 0), kw)
            if pcon:
                sig = tuple(sorted(pcon.items(), key=lambda kv: (-kv[1], kv[0])))
                groups[sig] = groups.get(sig, 0) + 1
    stats["bad_power_connectors"] += bad_power
    if not con:
        stats["no_usable_connector"] += 1
        raise ValueError("no usable connector")

    return {
        "id": sid,
        "nm": first_value(child(site, "name")),
        "op": tidy_operator(op_raw) if op_raw else "Operador desconocido",
        "a": address,
        "t": town,
        "p": province,
        "h": tidy_hours(label.text if label is not None else ""),
        "lat": round(lat, 5),
        "lon": round(lon, 5),
        "kw": max(con.values()),
        "con": dict(sorted(con.items(), key=lambda kv: (-kv[1], kv[0]))),
        "n": points,
        # Charge points grouped by what they offer: [[count, {type: kW}], ...],
        # most powerful first. Lets the page count the points that suit a car.
        "pts": [[cnt, dict(sig)] for sig, cnt in
                sorted(groups.items(), key=lambda kv: (-kv[0][0][1], -kv[1]))],
        "pay": sorted(pay),
        "ty": SITE_TYPES.get((type_el.text or "").strip(), "") if type_el is not None else "",
    }


def transform(raw):
    if not isinstance(raw, (bytes, bytearray)):
        raise DataError("raw input must be bytes")
    head = bytes(raw[:4096])
    if b"<!DOCTYPE" in head or b"<!ENTITY" in raw:
        # The feed never uses a DTD; refuse rather than let expat expand entities.
        raise DataError("XML contains a DOCTYPE/ENTITY declaration; refusing to parse")

    updated, root_checked = None, False
    stats = {k: 0 for k in ("missing:coords", "missing:operator", "missing:town",
                            "missing:connector_fields", "bad_coords", "bad_power_connectors",
                            "no_usable_connector", "duplicate_id")}
    out, seen, total, bad = [], set(), 0, 0
    try:
        for event, el in ET.iterparse(io.BytesIO(raw), events=("start", "end")):
            if event == "start":
                if not root_checked:
                    root_checked = True
                    if ln(el.tag) != "payload" or PUBLICATION_TYPE not in (el.get(XSI_TYPE) or ""):
                        raise DataError(f"unexpected root element {el.tag} {el.get(XSI_TYPE)!r}")
                continue
            name = ln(el.tag)
            if name == "publicationTime" and updated is None:
                updated = (el.text or "").strip()
            elif name == "energyInfrastructureSite":
                total += 1
                try:
                    rec = parse_site(el, stats)
                except (TypeError, ValueError):
                    bad += 1
                    rec = None
                if rec is not None:
                    if not rec["id"] or rec["id"] in seen:
                        stats["duplicate_id"] += 1
                        bad += 1
                    else:
                        seen.add(rec["id"])
                        out.append(rec)
                el.clear()
    except ET.ParseError as e:
        raise DataError(f"XML parse error: {e}")

    if not root_checked:
        raise DataError("empty document")
    try:
        updated = dt.datetime.fromisoformat(updated).isoformat(timespec="seconds")
    except (TypeError, ValueError):
        raise DataError(f"bad or missing publicationTime {updated!r}")

    log(f"sites={total} kept={len(out)} bad={bad} " + " ".join(f"{k}={v}" for k, v in stats.items()))
    if total < MIN_SITES:
        raise DataError(f"only {total} sites in source (< {MIN_SITES})")
    # Guard against renamed/moved fields: these must exist on (nearly) every site.
    for key in ("missing:coords", "missing:operator", "missing:town"):
        if stats[key] > total * MAX_BAD_ROW_RATIO:
            raise DataError(f"{key} on {stats[key]} sites (renamed upstream?)")
    if bad > total * MAX_BAD_ROW_RATIO:
        raise DataError(f"{bad} unusable sites (> {MAX_BAD_ROW_RATIO:.0%})")
    if len(out) < MIN_SITES:
        raise DataError(f"only {len(out)} usable sites (< {MIN_SITES})")
    if sum(1 for s in out if "CCS2" in s["con"]) < len(out) * 0.2:
        raise DataError("suspiciously few CCS2 sites (connector codes changed?)")

    out.sort(key=lambda s: (len(s["id"]), s["id"]))
    return {"updated": updated, "count": len(out), "s": out}


# --------------------------------------------------------------------------- write

def write_atomic(path, obj):
    path = os.path.abspath(path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    payload = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    json.loads(payload)  # round-trip sanity check
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".chargers-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(payload)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise
    log(f"wrote {path} ({len(payload):,} bytes)")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", default="data/chargers.json", help="output file")
    ap.add_argument("--input", help="parse a previously downloaded raw XML file instead of fetching")
    args = ap.parse_args(argv)
    try:
        if args.input:
            if os.path.getsize(args.input) > MAX_BYTES:
                raise DataError(f"input file larger than {MAX_BYTES:,} bytes")
            with open(args.input, "rb") as f:
                raw = f.read()
        else:
            raw = fetch_raw()
        result = transform(raw)
        write_atomic(args.out, result)
    except (DataError, OSError, ValueError) as e:
        log(f"ERROR: {e}")
        log("Existing output (if any) was left unchanged.")
        return 1
    log(f"OK: {result['count']} sites, updated {result['updated']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
