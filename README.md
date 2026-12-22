# Cargadores eléctricos cerca

A small static website that uses your location to show nearby **public EV charging points in
Spain**, filtered by **connector type**, **minimum power** and **operator**. It runs entirely in
the browser and is hosted for free on GitHub Pages: no backend, no database, no API keys.

It deliberately shows **no prices and no live availability**: the official open data has neither.
The page says so and points users to the operator's app.

## How it works

```
DGT NAP (DATEX II XML) ──(GitHub Action, every 6 h)──► scripts/fetch_chargers.py ──► data/chargers.json
                                                                                        │
          GitHub Pages ◄── upload-pages-artifact + deploy-pages ◄── index.html, css/, js/, vendor/, data/
                 │
                 ▼
    Browser: loads chargers.json, gets your position, filters and computes distances locally
```

1. **Data pipeline**: `.github/workflows/deploy.yml` runs every 6 hours (at minute 43), on manual
   dispatch, and on every push to `main`. The source is republished once a day (around 09:15 UTC).
   The workflow runs `scripts/fetch_chargers.py` (Python standard library only), which:
   - downloads `electrolineras.xml` (about 84 MB) from the DGT National Access Point:
     `https://nap.dgt.es/datex2/v3/miterd/EnergyInfrastructureTablePublication/electrolineras.xml`.
     It makes 3 attempts with backoff, with TLS verification on and no cipher changes needed;
   - parses the DATEX II v3 `EnergyInfrastructureTablePublication` with `xml.etree.ElementTree`
     (`iterparse`, namespace-agnostic). It refuses any document that declares a DOCTYPE or
     entities;
   - flattens each site (about 12,200 sites, 36,000 charge points and 43,000 connectors) into one
     record:
     - converts power from W to kW, keeping the best power per connector type;
     - maps connector codes to short names (`iec62196T2COMBO` → `CCS2`, `iec62196T2` → `T2`, …);
     - maps legal operator names to brand names (`ENDESA X WAY, S.L.` → `Endesa X`);
     - tidies opening hours (`Lun–Vie 09:00–21:30 · Sáb–Dom 24 h`);
     - moves trailing articles in place names to the front (`Palmas, Las` → `Las Palmas`);
   - writes a compact `data/chargers.json` (about 3.5 MB, about 0.65 MB gzipped) through a temp file +
     `os.replace`, so a half-written file is never served.

   **Sanity checks.** The script exits with an error if:
   - fetching or parsing fails;
   - there are fewer than 9,700 sites (about 80% of the Dec 2026 count);
   - more than 5% of sites are unusable;
   - coordinates, operator or town are missing on more than 5% of sites (renamed upstream fields);
   - too few sites have CCS2 (changed connector codes).

   When that happens, **the job fails and nothing is deployed**: the previously published site and
   data stay online, and GitHub emails you about the failed run. Sites outside Spain's bounding
   box (lat 27–44.5, lon −18.5–4.6) and connectors with an implausible power (outside 1–1000 kW)
   are dropped.

   The data is **not committed** to the repository. Each run generates it fresh and ships it only
   inside the Pages artifact.

2. **Frontend**: plain HTML, CSS and JavaScript, mobile first, no build step. Leaflet and
   Leaflet.markercluster are vendored in `vendor/`, copied from the npm packages and checked
   against the npm registry's integrity hashes. The page:
   - shows "Datos actualizados: …", highlighted in amber if the data is more than 48 hours old;
   - gets your position from GPS. If you deny it, you can tap the map or search for a town
     (Nominatim);
   - filters by **connector** (CCS2, Tipo 2, CHAdeMO, Schuko, Otros), **minimum power** (any /
     ≥22 / ≥50 / ≥150 / ≥250 kW) and **operators** (a multi-select that is remembered as "my operators").
     A site matches if at least one connector has a selected type and enough power. The power
     shown is the best among the matching connectors, and the point count only includes charge
     points that have such a connector ("2 de 8 puntos compatibles");
   - computes haversine distances locally and lists the matching sites within the radius
     (1–50 km) in two tabs: **Más cercanas** and **Más potentes**. When none are in the radius,
     it shows the 5 nearest matches;
   - colours by power band: lenta < 22 kW, semirrápida 22–49, rápida 50–149, ultrarrápida 150–249,
     hiperrápida ≥ 250. Sites within the radius get labels such as `150 kW · 4`: the best power ·
     the number of compatible charge points. Clusters of labels use the same format (best power
     among the sites · total compatible points) and are told apart by a halo. The rest of the
     sites are clustered dots;
   - opens navigation in Google Maps, Waze, Apple Maps (Apple devices) or any app (`geo:` on
     Android).
3. **Route mode ("En ruta")**: you enter an origin (town search, or "📍 Yo" for your position)
   and a destination (town search, or "Elegir en el mapa" and a tap on the map), and pick a
   corridor width (1–10 km either side of the route). If the origin is already filled in, a tap on
   the map searches the route straight away. The page then:
   - asks the public OSRM server run by FOSSGIS
     (`routing.openstreetmap.de/routed-car/…`) for the road route. Only the two coordinates are
     sent. Requests start only when you press "Buscar ruta", are limited to 1 per second and are
     cached. While a road route is shown, the map credits FOSSGIS/OSRM and links to "Mejorar el
     mapa" (OpenStreetMap's fix-the-map page), as its usage policy asks;
   - if that server fails, refuses (e.g. HTTP 429) or doesn't answer within 20 s, falls back to a
     **straight line** from A to B. The line is drawn dashed and a warning says that distances are
     measured to that line, not to the road;
   - measures, in the browser, each charger's distance to the route and its km along it. Route
     segments are indexed in a 10 km grid, so each charger only checks the parts of the route near
     it;
   - lists the matching chargers inside the corridor **in route order** ("km 145 · a 1,2 km de la
     ruta") or by power, with the same filters as the normal mode. "Empezar desde" sets where the
     route-order list starts:
     - **Origen:** from km 0 forwards;
     - **Mitad:** closest to the halfway point first, before or after it ("38 km después de la
       mitad");
     - **Destino:** from the end backwards ("faltan 12 km").

     The choice is remembered like the other preferences. "Más potentes" and the map popups keep
     plain km;
   - draws the route, the A/B pins and the corridor. The corridor is a translucent line exactly as
     wide as the corridor at the current zoom, accurate to a few % across Spain;
   - in the "Ir" dialog, adds a Google Maps link for the whole trip with the charger as a stop
     (A → charger → B), as well as the usual link to the charger alone.

   Not saved: the origin, destination and route. Only the mode, the corridor width and the list start are remembered,
   like the other preferences. The distance to the route is a straight-line distance, not the real
   detour by road.

### Data format (`data/chargers.json`)

```json
{"updated": "2026-12-04T10:16:49+01:00", "count": 12176,
 "s": [{"id": "C7OVIRP6J6MDGGWVRB6L", "nm": "Repsol ES, Adria Sole Giralt", "op": "Repsol",
        "a": "Cr N-230, Km 15", "t": "Alguaire", "p": "Lleida", "h": "",
        "lat": 41.73329, "lon": 0.59136, "kw": 50,
        "con": {"CCS2": 50, "CHAdeMO": 50, "T2": 43.6}, "n": 1,
        "pts": [[1, {"CCS2": 50, "CHAdeMO": 50, "T2": 43.6}]],
        "pay": ["app", "rfid"], "ty": "open"}]}
```

| Key | Meaning |
|---|---|
| `updated` | Source `publicationTime` (ISO 8601) |
| `id` | Site id from the source |
| `nm` | Site name |
| `op` | Operator (brand name where known, otherwise the cleaned legal name) |
| `a`, `t`, `p` | Address, town (municipio), province |
| `h` | Opening hours, tidied. `""` = not stated in the source (about half of the sites) |
| `lat`, `lon` | WGS84, 5 decimals |
| `kw` | Site maximum power in kW |
| `con` | Max kW per connector type: `CCS2`, `T2`, `CHAdeMO`, `Schuko`, `T1`, `CCS1`, `CEE`, `T3`, `Otro` |
| `n` | Number of charge points (DATEX `refillPoint`s) |
| `pts` | Charge points grouped by what they offer: `[[count, {type: kW}], …]`, most powerful first. The counts add up to `n`. Used to count the points that suit the selected filters |
| `pay` | Accepted methods: `app`, `rfid`, `nfc`, `tarjeta` (credit/debit card or pinpad) |
| `ty` | Site type: `street`, `open` (open-air area), `indoor`, or `""` |

Known gaps in the source:
- `accessibility` is always empty, which is why the site type (`ty`) is shown instead;
- there are no operator URLs, prices or live status;
- opening hours are often missing, and some look odd (e.g. Monday listed as 00:00–23:59 among
  daytime hours). They are shown as published.

### Privacy and security

- **Location:** your coordinates never leave the browser: distances and filtering are computed
  locally. There are no analytics and no cookies. Only UI preferences (connectors, minimum power,
  operators, radius) are saved in `localStorage`.
- **What other servers do see:**
  - the map downloads tiles for the visible area from `tile.openstreetmap.org`. That server gets
    your IP address and, from the tiles it serves, the rough area you are looking at (once the map
    centres on you, roughly where you are);
  - GitHub Pages, which hosts the site, gets your IP address too.

  The footer says this in Spanish.
- **Town search:** only the typed text is sent to Nominatim (OpenStreetMap). Requests start only
  when you search, are limited to 1 per second and are cached, per the Nominatim usage policy.
- **Route mode:** the origin and destination coordinates are sent to the FOSSGIS routing server,
  which keeps them in its server log (see the FOSSGIS privacy policy). This only happens when you
  press "Buscar ruta". The footer says this too.
- **Third-party text:** all text from the dataset and from Nominatim is inserted with
  `textContent` / DOM APIs, never `innerHTML`.
- **Content-Security-Policy:** scripts and styles can only come from the site itself. Images can
  also come from OSM tiles, and network requests can also go to Nominatim and the FOSSGIS
  routing server.
- **Workflow:**
  - it uses minimal permissions: `contents: read` to build, and `pages: write` + `id-token: write`
    only in the deploy job;
  - Actions are pinned to commit SHAs;
  - checkout doesn't keep credentials;
  - the script runs with `python3 -I`;
  - it refuses a download larger than 300 MB;
  - Dependabot (`.github/dependabot.yml`) opens a monthly pull request when a pinned Action has a
    new release.
- **Shared origin:** every project site on the same account is served from `<user>.github.io`, so
  browsers treat them as one site. They share location permissions and `localStorage`, and an
  injection flaw in one would affect the others. A custom domain per project avoids this.
- **The main risk is the GitHub account:** anyone who can push to `main` can publish any
  JavaScript. Use two-factor authentication on the account.

## Run locally

Requires Python 3.9+ (no packages needed).

```sh
python scripts/fetch_chargers.py          # writes data/chargers.json
python -m http.server 8000 --bind 127.0.0.1
```

Open <http://localhost:8000>. Browsers allow geolocation on `localhost`. To test GPS on a phone you
need HTTPS, for example the deployed GitHub Pages site.

Useful options:

```sh
python scripts/fetch_chargers.py --out /tmp/chargers.json        # write elsewhere
python scripts/fetch_chargers.py --input electrolineras.xml      # parse a saved XML file offline
```

## Deploy on GitHub Pages

1. Push this repository to GitHub (branch `main`).
2. In the repository: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Go to **Actions → "Update chargers and deploy" → Run workflow** for the first deployment (or just
   push to `main`). The site URL appears in the run summary and under Settings → Pages.

After that, the data refreshes automatically.

Notes:
- **The GitHub scheduler is unreliable:** runs can start late or be skipped, especially on new
  repositories. The 6-hour schedule leaves plenty of margin for daily data. For a guaranteed
  refresh, trigger the workflow from outside:
  - use e.g. cron-job.org to call
    `POST https://api.github.com/repos/<owner>/<repo>/actions/workflows/deploy.yml/dispatches`
    with body `{"ref":"main"}`;
  - authenticate with a **fine-grained token limited to this repository**, with permission
    *Actions: read and write*.
- **GitHub disables scheduled workflows after 60 days without repository activity.** Re-enable
  the workflow from the Actions tab, or push a commit.

## Maintenance

- **Operator names:** add entries to `OPERATOR_ALIASES` in `scripts/fetch_chargers.py` (keys are
  the casefolded source name).
- **New connector codes** in the source show up as `Otro` (under the "Otros" filter) until they
  are added to `CONNECTORS`.
- **Vendored libraries:**
  1. Download the package tarball from `https://registry.npmjs.org/<name>/<version>`.
  2. Check it against the `dist.integrity` value in the registry metadata.
  3. Copy the `dist/` files into `vendor/<name>/`.

  The current versions are `leaflet@1.9.4` and `leaflet.markercluster@1.5.3`.
  `MarkerCluster.Default.css` isn't needed, because the cluster styles are custom.

## Credits

- **Data:** Ministerio para la Transición Ecológica y el Reto Demográfico (MITECO), under
  Real Decreto 184/2022 and Orden TED/445/2023. It is published by the DGT on the
  [National Access Point](https://nap.dgt.es/dataset/puntos-de-recarga-electrica-para-vehiculos)
  under a Creative Commons Attribution (CC BY) licence. Operator names, opening hours and place
  names are simplified for display.
- **Map:** © OpenStreetMap contributors.
- **Libraries:** Leaflet (BSD-2-Clause), Leaflet.markercluster (MIT).
