/* EV charger finder — runs entirely in the browser.
 * Security: all dataset / third-party text is inserted with textContent or
 * DOM APIs, never innerHTML. The user's position never leaves the page;
 * in route mode only the chosen origin and destination go to the route server. */
(function () {
  'use strict';

  var DATA_URL = 'data/chargers.json';
  var PAGE_SIZE = 30;
  var FALLBACK_N = 5;                       // nearest matches shown when none are in the radius
  var STALE_MS = 48 * 60 * 60 * 1000;       // source updates daily
  var PREFS_KEY = 'evf-prefs';

  // Filter chips. "Otros" groups the rare connector codes.
  var CHIP_CODES = { CCS2: ['CCS2'], T2: ['T2'], CHAdeMO: ['CHAdeMO'], Schuko: ['Schuko'],
    Otros: ['T1', 'CCS1', 'CEE', 'T3', 'Otro'] };
  var CHIP_LABEL = { CCS2: 'CCS2', T2: 'Tipo 2', CHAdeMO: 'CHAdeMO', Schuko: 'Schuko', Otros: 'Otros' };
  var CONN_LABEL = { CCS2: 'CCS2', T2: 'Tipo 2', CHAdeMO: 'CHAdeMO', Schuko: 'Schuko', T1: 'Tipo 1',
    CCS1: 'CCS1', CEE: 'CEE industrial', T3: 'Tipo 3', Otro: 'Otro' };
  var MIN_KW = [0, 22, 50, 150, 250];
  var SITE_TYPE = { street: 'En la calle', open: 'Al aire libre', indoor: 'En interior' };
  var PAY_LABEL = { app: 'App', rfid: 'Tarjeta RFID', nfc: 'NFC', tarjeta: 'Tarjeta bancaria' };
  var BAND_NAME = { slow: 'Lenta', semi: 'Semirrápida', fast: 'Rápida', ultra: 'Ultrarrápida', hyper: 'Hiperrápida' };

  var state = {
    sites: [],
    dist: null,          // Float64Array: km from the user, same index as sites
    eff: null,           // Float32Array: best kW among connectors that pass the filters (0 = hidden)
    cnt: null,           // Uint16Array: charge points with at least one connector that passes the filters
    pos: null,           // {lat, lon}
    radius: 10,
    mode: 'near',        // 'near' | 'route'
    corridor: 3,         // km either side of the route
    routeStart: 'origin', // route list order: 'origin' | 'half' | 'dest'
    pickingDest: false,  // route mode: next map tap sets the destination
    route: null,         // {coords, km, min, straight, a, b, along, off, lat0}
    chips: ['CCS2', 'T2'],
    minKw: 0,
    ops: [],             // selected operator names; empty = all operators
    tab: 'near',
    shown: { near: PAGE_SIZE, power: PAGE_SIZE },
    picking: false,
    inR: new Set(),      // indices shown as labels (in radius and matching)
    near: [],            // in radius, by distance
    power: [],           // in radius, by power then distance
    fallback: []         // nearest matches outside the radius when none inside
  };

  // ------------------------------------------------------------------ helpers
  var $ = function (id) { return document.getElementById(id); };

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  var nfKw = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 });
  var nfKm1 = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 });
  var nfKm0 = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 0 });
  var nfInt = new Intl.NumberFormat('es-ES');

  function fmtKw(kw) { return nfKw.format(kw) + ' kW'; }
  function fmtDist(km) {
    if (km < 1) return Math.round(km * 1000 / 10) * 10 + ' m';
    return (km < 10 ? nfKm1 : nfKm0).format(km) + ' km';
  }
  function band(kw) { return kw >= 250 ? 'hyper' : kw >= 150 ? 'ultra' : kw >= 50 ? 'fast' : kw >= 22 ? 'semi' : 'slow'; }

  function haversine(lat1, lon1, lat2, lon2) {
    var R = 6371.0088, rad = Math.PI / 180;
    var dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function setStatus(msg, warn) {
    var s = $('status');
    s.textContent = msg || '';
    s.classList.toggle('warn', !!warn);
  }

  function loadPrefs() {
    try {
      var p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      if (p.radius >= 1 && p.radius <= 50) state.radius = Math.round(p.radius);
      if (p.corridor >= 1 && p.corridor <= 10) state.corridor = Math.round(p.corridor);
      if (p.mode === 'route' || p.mode === 'near') state.mode = p.mode;
      if (['origin', 'half', 'dest'].indexOf(p.routeStart) >= 0) state.routeStart = p.routeStart;
      if (Array.isArray(p.chips)) state.chips = p.chips.filter(function (c) { return c in CHIP_CODES; });
      if (MIN_KW.indexOf(p.minKw) >= 0) state.minKw = p.minKw;
      if (Array.isArray(p.ops)) state.ops = p.ops.filter(function (o) { return typeof o === 'string'; }).slice(0, 200);
    } catch (e) { /* ignore */ }
  }
  function savePrefs() {
    // Only UI preferences are stored — never the location or a route.
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({
        radius: state.radius, corridor: state.corridor, mode: state.mode, routeStart: state.routeStart,
        chips: state.chips, minKw: state.minKw, ops: state.ops
      }));
    } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------------ filters
  // Effective power of a site = best kW among its connectors whose type is
  // selected and whose power reaches the minimum. 0 means the site is hidden.
  // Compatible points = charge points with at least one such connector.
  function computeEff() {
    var codes = {}, anyChip = state.chips.length > 0;
    state.chips.forEach(function (c) { CHIP_CODES[c].forEach(function (k) { codes[k] = true; }); });
    var ops = state.ops.length ? new Set(state.ops) : null;
    var st = state.sites, n = st.length, min = state.minKw;
    var eff = new Float32Array(n), cnt = new Uint16Array(n);
    for (var i = 0; i < n; i++) {
      if (ops && !ops.has(st[i].op)) continue;
      var pts = st[i].pts, best = 0, count = 0;
      for (var g = 0; g < pts.length; g++) {
        var con = pts[g][1], ok = false;
        for (var k in con) {
          if ((!anyChip || codes[k]) && con[k] >= min) {
            ok = true;
            if (con[k] > best) best = con[k];
          }
        }
        if (ok) count += pts[g][0];
      }
      eff[i] = best;
      cnt[i] = count;
    }
    state.eff = eff;
    state.cnt = cnt;
  }
  function visible(i) { return state.eff[i] > 0; }
  function chipMatches(code) {
    if (!state.chips.length) return true;
    return state.chips.some(function (c) { return CHIP_CODES[c].indexOf(code) >= 0; });
  }

  // ------------------------------------------------------------------ map
  var map = L.map('map', { zoomControl: true }).setView([40.2, -3.6], 6);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
  }).addTo(map);
  // Keep Leaflet in sync when the layout changes (rotation, desktop/mobile switch).
  if ('ResizeObserver' in window) {
    new ResizeObserver(function () { map.invalidateSize(); }).observe($('map'));
  }

  // chunkedLoading stays off: chunked (asynchronous) adds can interleave with
  // the moves between the two cluster groups below and corrupt their state.
  // animate stays off: interrupted split/merge animations leave markercluster
  // stuck "animating" and showing stale bubbles, even at max zoom.
  var cluster = L.markerClusterGroup({
    chunkedLoading: false,
    animate: false,
    // Keep clustering at every zoom so sites at the same spot never hide each
    // other: at max zoom a tap on the bubble spreads them out ("spiderfy").
    maxClusterRadius: function (z) { return z >= 15 ? 20 : 50; },
    showCoverageOnHover: false,
    iconCreateFunction: function (c) {
      var n = c.getChildCount();
      var size = n < 50 ? 34 : n < 500 ? 42 : 50;
      var div = el('div', null, String(n));
      return L.divIcon({ html: div, className: 'cl', iconSize: L.point(size, size) });
    }
  });
  map.addLayer(cluster);

  // Sites inside the radius are shown as coloured "kW" labels in their own
  // cluster group, whose bubbles show the most powerful site inside.
  // Label: "150 kW · 4" = best power · compatible charge points. Clusters use
  // the same format (best power among the sites · total compatible points) and
  // are told apart by their halo, so there is no "+n" to confuse with points.
  function kwLabel(cls, kw, count) {
    var span = el('span', 'mkp ' + cls + ' band-' + band(kw), fmtKw(kw));
    span.appendChild(el('small', 'mkp-n', ' · ' + nfInt.format(count)));
    return L.divIcon({ html: span, className: 'mkp-wrap', iconSize: [0, 0] });
  }

  var labelLayer = L.markerClusterGroup({
    chunkedLoading: false,
    animate: false,
    maxClusterRadius: 80,   // labels ("150 kW · 12") are ~80-110 px wide; smaller radii let them overlap
    showCoverageOnHover: false,
    iconCreateFunction: function (c) {
      var kids = c.getAllChildMarkers(), best = 0, total = 0;
      kids.forEach(function (m) {
        if (state.eff[m._idx] > best) best = state.eff[m._idx];
        total += state.cnt[m._idx];
      });
      // A single child is drawn exactly like a plain site label.
      return kwLabel(kids.length === 1 ? '' : 'mkp-cl', best, total);
    }
  });
  map.addLayer(labelLayer);

  var markers = [];
  var userMarker = null, radiusCircle = null;
  var dotIcons = {};

  function dotIcon(b) {
    if (!dotIcons[b]) dotIcons[b] = L.divIcon({ className: 'mk band-' + b, iconSize: [12, 12] });
    return dotIcons[b];
  }

  var popupOpts = { maxWidth: 300, minWidth: 220, autoPanPaddingTopLeft: [52, 10], autoPanPaddingBottomRight: [10, 10] };

  function buildMarkers() {
    markers = state.sites.map(function (s, i) {
      var m = L.marker([s.lat, s.lon], { icon: dotIcon(band(s.kw)), title: s.op });
      m._idx = i;
      m._key = '';
      m._labelled = false;
      m.bindPopup(function (layer) {
        var wrap = el('div', 'popup');
        wrap.appendChild(card(layer._idx, true));
        return wrap;
      }, popupOpts);
      return m;
    });
  }

  var Z = { hyper: 500, ultra: 400, fast: 300, semi: 200, slow: 100 };

  // Set each marker's icon (dot or kW label) from the current state. Returns
  // the markers whose group changed, so they can be moved incrementally.
  function refreshMarkerIcons() {
    var toCluster = [], fromCluster = [], changed = false;
    for (var i = 0; i < markers.length; i++) {
      var m = markers[i], kw = state.eff[i];
      var labelled = kw > 0 && state.inR.has(i);
      var key = labelled ? 'p' + kw + '|' + state.cnt[i] : 'd' + band(kw > 0 ? kw : state.sites[i].kw);
      if (key === m._key) continue;
      changed = true;
      m._key = key;
      if (labelled !== m._labelled && kw > 0) (labelled ? fromCluster : toCluster).push(m);
      m._labelled = labelled;
      m.setIcon(labelled ? kwLabel('', kw, state.cnt[i]) : dotIcon(band(kw > 0 ? kw : state.sites[i].kw)));
      m.setZIndexOffset(labelled ? Z[band(kw)] : 0);
    }
    return { changed: changed, toCluster: toCluster, fromCluster: fromCluster };
  }

  // Full rebuild of both groups (after a filter change: visibility changed).
  // A marker must never be in both groups at once, and clearLayers() deletes
  // __parent on the markers it held, so both groups are emptied first.
  function rebuildGroups() {
    var dots = [], labels = [];
    markers.forEach(function (m) {
      if (!visible(m._idx)) return;
      (m._labelled ? labels : dots).push(m);
    });
    labelLayer.clearLayers();
    cluster.clearLayers();
    cluster.addLayers(dots);
    labelLayer.addLayers(labels);
  }

  // Incremental move (radius / position change): visibility is unchanged.
  function moveMarkers(r) {
    if (!r.changed) return;
    // 1) empty the label group, 2) move markers in/out of the dot group,
    // 3) refill the label group (also recomputes its "best" bubbles).
    labelLayer.clearLayers();
    if (r.fromCluster.length) cluster.removeLayers(r.fromCluster);
    if (r.toCluster.length) cluster.addLayers(r.toCluster);
    labelLayer.addLayers(markers.filter(function (m) { return m._labelled && visible(m._idx); }));
  }

  // ------------------------------------------------------------------ position
  function setPosition(lat, lon, label, warn) {
    state.pos = { lat: lat, lon: lon };
    state.shown = { near: PAGE_SIZE, power: PAGE_SIZE };
    var st = state.sites, d = new Float64Array(st.length);
    for (var i = 0; i < st.length; i++) d[i] = haversine(lat, lon, st[i].lat, st[i].lon);
    state.dist = d;

    if (!userMarker) {
      // An HTML marker (not an SVG circleMarker): SVG layers are scaled during
      // zoom animations, which made the dot balloon after big zoom jumps.
      userMarker = L.marker([lat, lon], {
        icon: L.divIcon({ className: 'me', iconSize: [18, 18] }),
        interactive: false, keyboard: false, zIndexOffset: 1000
      }).addTo(map);
      radiusCircle = L.circle([lat, lon], {
        radius: state.radius * 1000, color: '#1e88e5', weight: 2, fillOpacity: 0.06, interactive: false
      });
      if (state.mode === 'near') radiusCircle.addTo(map);
    } else {
      userMarker.setLatLng([lat, lon]);
      radiusCircle.setLatLng([lat, lon]);
    }
    setPicking(false);
    setStatus(label, warn);
    update({ fit: true });
  }

  function setPicking(on) {
    state.picking = on;
    $('btn-pick').setAttribute('aria-pressed', on ? 'true' : 'false');
    $('map').classList.toggle('picking', on);
    if (on) setStatus('Toca el mapa para fijar tu posición.');
  }

  function locate() {
    if (!('geolocation' in navigator)) {
      setPicking(true);
      setStatus('Tu navegador no permite obtener la ubicación. Toca el mapa o busca una localidad.', true);
      return;
    }
    setStatus('Obteniendo ubicación…');
    navigator.geolocation.getCurrentPosition(function (p) {
      var acc = Math.round(p.coords.accuracy);
      setPosition(p.coords.latitude, p.coords.longitude,
        'Usando tu ubicación (precisión ±' + nfInt.format(acc) + ' m).', acc > 2000);
    }, function (err) {
      setPicking(true);
      var msg = err.code === 1
        ? 'Permiso de ubicación denegado. Toca el mapa o busca una localidad.'
        : 'No se pudo obtener la ubicación. Toca el mapa o busca una localidad.';
      setStatus(msg, true);
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  }

  map.on('click', function (e) {
    if (!state.sites.length) return;
    if (state.mode === 'route') {
      if (state.pickingDest) pickDestOnMap(e.latlng.lat, e.latlng.lng);
      return;
    }
    if (state.picking || !state.pos) {
      setPosition(e.latlng.lat, e.latlng.lng, 'Posición elegida en el mapa.');
    }
  });

  // ------------------------------------------------------------------ compute
  function compute() {
    var st = state.sites, d = state.dist, eff = state.eff, r = state.radius;
    var inR = [], all = [];
    for (var i = 0; i < st.length; i++) {
      if (!eff[i]) continue;
      if (d[i] <= r) inR.push(i); else all.push(i);
    }
    var byDist = function (a, b) { return d[a] - d[b]; };
    state.near = inR.slice().sort(byDist);
    state.power = inR.slice().sort(function (a, b) { return (eff[b] - eff[a]) || (state.cnt[b] - state.cnt[a]) || (d[a] - d[b]); });
    state.inR = new Set(inR);
    state.fallback = [];
    if (!inR.length && all.length) {
      // Partial selection of the nearest few (no need to sort ~12k items).
      var best = [];
      for (var j = 0; j < all.length; j++) {
        var x = all[j];
        if (best.length < FALLBACK_N || d[x] < d[best[best.length - 1]]) {
          best.push(x);
          best.sort(byDist);
          if (best.length > FALLBACK_N) best.pop();
        }
      }
      state.fallback = best;
    }
  }

  // All changes go through update(), batched in one animation frame:
  // compute -> markers -> lists -> optional fit.
  var pending = false, pendingFit = false, pendingFilter = false;
  function update(opts) {
    opts = opts || {};
    pendingFit = pendingFit || !!opts.fit;
    pendingFilter = pendingFilter || !!opts.filter;
    if (pending) return;
    pending = true;
    requestAnimationFrame(function () {
      pending = false;
      var filterChanged = pendingFilter;
      pendingFilter = false;
      if (!state.sites.length) { pendingFit = false; return; }
      if (filterChanged || !state.eff) computeEff();
      if (state.mode === 'route') {
        if (state.route) computeRoute();
        else { state.inR = new Set(); state.near = []; state.power = []; state.fallback = []; }
      } else if (state.pos) {
        compute();
        radiusCircle.setRadius(state.radius * 1000);
      } else {
        state.inR = new Set(); state.near = []; state.power = []; state.fallback = [];
      }
      // Regroup markers first, then start any zoom, so the two never overlap.
      var moves = refreshMarkerIcons();
      if (filterChanged || !markersPlaced) { rebuildGroups(); markersPlaced = true; } else moveMarkers(moves);
      renderLists();
      updateCaption();
      if (pendingFit) {
        if (state.mode === 'route' && routeLayers) {
          map.fitBounds(routeLayers.line.getBounds(), { padding: [20, 20] });
        } else if (state.mode === 'near' && state.pos) {
          var b = L.latLng(state.pos.lat, state.pos.lon).toBounds(state.radius * 2000);
          map.fitBounds(b, { padding: [10, 10] });
        }
      }
      pendingFit = false;
    });
  }
  var markersPlaced = false;

  // ------------------------------------------------------------------ rendering
  function fmtKm(km) { return (km < 10 ? nfKm1 : nfKm0).format(km); }
  // Position text on a route card, relative to where the list starts.
  // Only the "En orden de ruta" list follows the chosen start; elsewhere it's plain km.
  function routeLead(along, fromStart) {
    var total = state.route.km;
    if (!fromStart) return 'km ' + fmtKm(along);
    if (state.routeStart === 'dest') {
      var left = Math.max(0, total - along);
      return left < 0.5 ? 'en el destino' : 'faltan ' + fmtKm(left) + ' km';
    }
    if (state.routeStart === 'half') {
      var d = along - total / 2;
      if (Math.abs(d) < 0.5) return 'en la mitad';
      return fmtKm(Math.abs(d)) + ' km ' + (d > 0 ? 'después' : 'antes') + ' de la mitad';
    }
    return 'km ' + fmtKm(along);
  }

  function card(i, inPopup, list) {
    var s = state.sites[i];
    var kw = state.eff && state.eff[i] ? state.eff[i] : s.kw;
    var li = el(inPopup ? 'div' : 'li', 'card band-' + band(kw));

    var main = el('div', 'card-main');
    var head = el('div', 'card-head');
    head.appendChild(el('span', 'op', s.op));
    var kwEl = el('span', 'kw', fmtKw(kw));
    kwEl.title = BAND_NAME[band(kw)] + (kw !== s.kw ? ' (máx. del sitio: ' + fmtKw(s.kw) + ')' : '');
    head.appendChild(kwEl);
    main.appendChild(head);
    if (s.nm && s.nm !== s.op) main.appendChild(el('div', 'site', s.nm));
    if (s.a) main.appendChild(el('div', 'addr', s.a));
    main.appendChild(el('div', 'town', s.t + (s.p && s.p !== s.t ? ' (' + s.p + ')' : '')));

    var conns = el('div', 'conns');
    Object.keys(s.con).forEach(function (code) {
      var c = el('span', 'conn' + (chipMatches(code) && s.con[code] >= state.minKw ? ' match' : ''),
        (CONN_LABEL[code] || code) + ' ' + fmtKw(s.con[code]));
      conns.appendChild(c);
    });
    main.appendChild(conns);

    var meta = el('div', 'meta');
    if (state.mode === 'route' && state.route && state.route.off[i] <= MAX_CORRIDOR) {
      meta.appendChild(el('span', 'dist', routeLead(state.route.along[i], list === 'near')));
      meta.appendChild(el('span', null, 'a ' + fmtDist(state.route.off[i]) + ' de la ruta'));
    } else if (state.mode === 'near' && state.dist) {
      meta.appendChild(el('span', 'dist', fmtDist(state.dist[i])));
    }
    var c = state.cnt && state.eff[i] ? state.cnt[i] : s.n;
    meta.appendChild(el('span', null, c === s.n
      ? (s.n === 1 ? '1 punto' : s.n + ' puntos')
      : c + ' de ' + s.n + ' puntos compatibles'));
    if (SITE_TYPE[s.ty]) meta.appendChild(el('span', 'muted', SITE_TYPE[s.ty]));
    meta.appendChild(s.h ? el('span', null, '🕒 ' + s.h) : el('span', 'muted', '🕒 Horario no indicado'));
    if (s.pay && s.pay.length) {
      var hasCard = s.pay.indexOf('tarjeta') >= 0;
      meta.appendChild(el('span', hasCard ? 'cardpay' : 'muted',
        'Pago: ' + s.pay.map(function (p) { return PAY_LABEL[p] || p; }).join(' · ')));
    }
    main.appendChild(meta);
    li.appendChild(main);

    var actions = el('div', 'card-actions');
    var go = el('button', 'btn go', 'Ir');
    go.type = 'button';
    go.setAttribute('aria-label', 'Ir a ' + s.op + (s.a ? ', ' + s.a : ''));
    go.addEventListener('click', function (ev) { ev.stopPropagation(); openGo(i); });
    actions.appendChild(go);
    if (!inPopup) {
      var show = el('button', 'btn btn-ghost', 'Mapa');
      show.type = 'button';
      show.setAttribute('aria-label', 'Ver ' + s.op + ' en el mapa');
      show.addEventListener('click', function () { showOnMap(i); });
      actions.appendChild(show);
    }
    li.appendChild(actions);
    return li;
  }

  function renderList(box, key) {
    var items = state[key];
    if (!items.length) {
      if (state.fallback.length) {
        box.appendChild(el('p', 'list-note', 'Ningún punto cumple los filtros en ' + state.radius +
          ' km. Los más cercanos que sí los cumplen:'));
        var ol0 = el('ol');
        state.fallback.forEach(function (i) { ol0.appendChild(card(i, false)); });
        box.appendChild(ol0);
      } else if (state.mode === 'route') {
        box.appendChild(el('p', 'empty', 'Ningún punto cumple los filtros a menos de ' + state.corridor +
          ' km de la ruta. Amplía la distancia o cambia los filtros.'));
      } else {
        box.appendChild(el('p', 'empty', 'Ningún punto de recarga cumple estos filtros. Prueba con otros conectores, menos potencia u otros operadores.'));
      }
      return;
    }
    var ol = el('ol');
    items.slice(0, state.shown[key]).forEach(function (i) { ol.appendChild(card(i, false, key)); });
    box.appendChild(ol);
    var rest = items.length - state.shown[key];
    if (rest > 0) {
      var more = el('button', 'btn btn-ghost more', 'Mostrar más (' + nfInt.format(rest) + ' restantes)');
      more.type = 'button';
      more.addEventListener('click', function () { state.shown[key] += PAGE_SIZE; renderLists(); });
      box.appendChild(more);
    }
  }

  function renderLists() {
    var nearBox = $('list-near'), powerBox = $('list-power');
    nearBox.replaceChildren();
    powerBox.replaceChildren();
    var route = state.mode === 'route', ready = route ? !!state.route : !!state.pos;
    $('route-start').hidden = !(route && ready && state.tab === 'near');
    $('tab-near').textContent = (route ? 'En orden de ruta' : 'Más cercanas') +
      (ready ? ' (' + nfInt.format(state.near.length) + ')' : '');
    if (!state.sites.length) return;
    if (route && !ready) {
      var rmsg = 'Indica el origen y el destino y pulsa «Buscar ruta».';
      nearBox.appendChild(el('p', 'empty', rmsg));
      powerBox.appendChild(el('p', 'empty', rmsg));
      return;
    }
    if (!ready) {
      var msg = 'Indica tu ubicación para ver los puntos de recarga cercanos.';
      nearBox.appendChild(el('p', 'empty', msg));
      powerBox.appendChild(el('p', 'empty', msg));
      return;
    }
    renderList(nearBox, 'near');
    renderList(powerBox, 'power');
  }

  function showOnMap(i) {
    var m = markers[i];
    $('map').scrollIntoView({ behavior: 'smooth', block: 'start' });
    (m._labelled ? labelLayer : cluster).zoomToShowLayer(m, function () { m.openPopup(); });
  }

  function setTab(tab) {
    state.tab = tab;
    var near = tab === 'near';
    $('tab-near').setAttribute('aria-selected', String(near));
    $('tab-power').setAttribute('aria-selected', String(!near));
    $('list-near').hidden = !near;
    $('list-power').hidden = near;
    $('route-start').hidden = !(near && state.mode === 'route' && state.route);
  }

  // ------------------------------------------------------------------ navigation dialog
  var isAndroid = /Android/i.test(navigator.userAgent);
  var isApple = /iPhone|iPad|iPod|Macintosh/i.test(navigator.userAgent);

  function navLink(label, href, primary) {
    var a = el('a', 'btn' + (primary ? '' : ' btn-ghost'), label);
    a.href = href;
    if (/^https:/.test(href)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    a.addEventListener('click', function () { setTimeout(function () { $('go-dialog').close(); }, 300); });
    return a;
  }

  function openGo(i) {
    var s = state.sites[i];
    var ll = s.lat + ',' + s.lon;
    $('go-title').textContent = s.op;
    $('go-addr').textContent = [s.a, s.t].filter(Boolean).join(', ');
    var box = $('go-links');
    box.replaceChildren();
    var r = state.route;
    if (state.mode === 'route' && r && r.off[i] <= MAX_CORRIDOR) {
      // The whole trip with the charger as a stop: A -> charger -> B.
      var la = r.a.lat.toFixed(5) + ',' + r.a.lon.toFixed(5), lb = r.b.lat.toFixed(5) + ',' + r.b.lon.toFixed(5);
      var first = function (t) { return t.split(',')[0]; };
      box.appendChild(navLink('Google Maps: ' + first(r.a.label) + ' → parada → ' + first(r.b.label),
        'https://www.google.com/maps/dir/?api=1&origin=' + la + '&destination=' + lb + '&waypoints=' + ll +
        '&travelmode=driving', true));
      box.appendChild(navLink('Google Maps: solo hasta el cargador', 'https://www.google.com/maps/dir/?api=1&destination=' + ll));
    } else {
      box.appendChild(navLink('Google Maps', 'https://www.google.com/maps/dir/?api=1&destination=' + ll, true));
    }
    box.appendChild(navLink('Waze', 'https://waze.com/ul?ll=' + ll + '&navigate=yes'));
    if (isApple) box.appendChild(navLink('Apple Maps', 'https://maps.apple.com/?daddr=' + ll));
    if (isAndroid) box.appendChild(navLink('Otra app…', 'geo:' + ll + '?q=' + ll + '(' + encodeURIComponent(s.op) + ')'));
    var dlg = $('go-dialog');
    map.closePopup();
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }

  $('go-close').addEventListener('click', function () { $('go-dialog').close(); });
  $('go-dialog').addEventListener('click', function (e) {
    if (e.target === e.currentTarget) e.currentTarget.close(); // tap on backdrop
  });

  // ------------------------------------------------------------------ town search (Nominatim)
  var lastSearch = 0, searchCache = new Map();

  function nominatim(q) {
    if (searchCache.has(q)) return Promise.resolve(searchCache.get(q));
    var wait = Math.max(0, lastSearch + 1100 - Date.now()); // policy: max 1 request/second
    lastSearch = Date.now() + wait;
    return new Promise(function (r) { setTimeout(r, wait); }).then(function () {
      var url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&countrycodes=es&featureType=city&accept-language=es&q=' +
        encodeURIComponent(q);
      return fetch(url, { headers: { Accept: 'application/json' } });
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      var res = (Array.isArray(j) ? j : []).map(function (x) {
        return { name: String(x.display_name || ''), lat: parseFloat(x.lat), lon: parseFloat(x.lon) };
      }).filter(function (x) { return isFinite(x.lat) && isFinite(x.lon); });
      searchCache.set(q, res);
      return res;
    });
  }

  function choosePlace(p) {
    $('search-results').hidden = true;
    setPosition(p.lat, p.lon, 'Cerca de: ' + p.name.split(',').slice(0, 2).join(','));
  }

  $('search').addEventListener('submit', function (e) {
    e.preventDefault();
    var q = $('search-q').value.trim();
    if (q.length < 2 || !state.sites.length) return;
    var box = $('search-results');
    setStatus('Buscando…');
    nominatim(q).then(function (res) {
      box.replaceChildren();
      if (!res.length) { box.hidden = true; setStatus('No se encontró "' + q + '".', true); return; }
      if (res.length === 1) { choosePlace(res[0]); return; }
      res.forEach(function (p) {
        var li = el('li'), b = el('button', null, p.name);
        b.type = 'button';
        b.addEventListener('click', function () { choosePlace(p); });
        li.appendChild(b);
        box.appendChild(li);
      });
      box.hidden = false;
      setStatus('Elige un resultado:');
    }).catch(function () {
      setStatus('La búsqueda no está disponible ahora mismo. Toca el mapa para fijar tu posición.', true);
    });
  });

  // ------------------------------------------------------------------ route mode
  // A -> B: the road route comes from the public OSRM server run by FOSSGIS
  // (usage policy: max 1 request/second, no heavy use, attribution + "fix the
  // map" link). If it fails or refuses, a straight line A -> B is used instead
  // and the page says so. Only A and B are sent; filtering happens here.
  var ROUTE_URL = 'https://routing.openstreetmap.de/routed-car/route/v1/driving/';
  var MAX_CORRIDOR = 10;                       // km; the slider's maximum
  var ROUTE_ATTR = 'Ruta: <a href="https://routing.openstreetmap.de/about.html">FOSSGIS / OSRM</a> · ' +
    '<a href="https://www.openstreetmap.org/fixthemap">Mejorar el mapa</a>';   // constant text, no data
  var ends = { a: null, b: null };             // chosen endpoints {lat, lon, label}
  var routeLayers = null;                      // {corridor, line, a, b, lat0}
  var routeAttr = false;
  var lastRoute = 0, routeCache = new Map();

  function fetchRoute(a, b) {
    var key = [a.lat, a.lon, b.lat, b.lon].map(function (v) { return v.toFixed(5); }).join(',');
    if (routeCache.has(key)) return Promise.resolve(routeCache.get(key));
    var wait = Math.max(0, lastRoute + 1100 - Date.now()); // policy: max 1 request/second
    lastRoute = Date.now() + wait;
    var timer = null;
    return new Promise(function (r) { setTimeout(r, wait); }).then(function () {
      var ctl = typeof AbortController === 'function' ? new AbortController() : null;
      if (ctl) timer = setTimeout(function () { ctl.abort(); }, 20000);
      var url = ROUTE_URL + a.lon.toFixed(5) + ',' + a.lat.toFixed(5) + ';' + b.lon.toFixed(5) + ',' + b.lat.toFixed(5) +
        '?overview=full&geometries=geojson&alternatives=false&steps=false';
      return fetch(url, { headers: { Accept: 'application/json' }, signal: ctl ? ctl.signal : undefined });
    }).then(function (r) {
      if (timer) clearTimeout(timer);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      var rt = j && j.code === 'Ok' && Array.isArray(j.routes) ? j.routes[0] : null;
      var c = rt && rt.geometry && rt.geometry.coordinates;
      if (!Array.isArray(c) || c.length < 2) throw new Error(j && j.code ? String(j.code) : 'sin ruta');
      var coords = [];
      for (var i = 0; i < c.length; i++) {
        var lon = Number(c[i] && c[i][0]), lat = Number(c[i] && c[i][1]);
        if (isFinite(lat) && isFinite(lon)) coords.push([lat, lon]);
      }
      if (coords.length < 2) throw new Error('geometría vacía');
      var res = { coords: coords, km: Number(rt.distance) / 1000, min: Number(rt.duration) / 60, straight: false };
      routeCache.set(key, res);
      return res;
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  function straightRoute(a, b) {
    return { coords: [[a.lat, a.lon], [b.lat, b.lon]], km: haversine(a.lat, a.lon, b.lat, b.lon), min: null, straight: true };
  }

  // For every site: km along the route to its nearest point (along) and the
  // distance to the route (off; Infinity beyond MAX_CORRIDOR). Segments are
  // split into pieces no longer than MAX_CORRIDOR and indexed in a grid of
  // MAX_CORRIDOR-sized cells, so each site only checks the pieces near it.
  function analyseRoute(coords) {
    var rad = Math.PI / 180, n = coords.length, G = MAX_CORRIDOR;
    var lat0 = 0, minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
    coords.forEach(function (c) {
      lat0 += c[0];
      if (c[0] < minLat) minLat = c[0]; if (c[0] > maxLat) maxLat = c[0];
      if (c[1] < minLon) minLon = c[1]; if (c[1] > maxLon) maxLon = c[1];
    });
    lat0 /= n;
    var kx = 111.32 * Math.cos(lat0 * rad), ky = 110.574;     // km per degree near the route
    var cum = new Float64Array(n);
    for (var i = 1; i < n; i++) cum[i] = cum[i - 1] + haversine(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);

    var grid = new Map(), pieces = [];
    function cellKey(cx, cy) { return cx + ':' + cy; }
    for (var s = 0; s < n - 1; s++) {
      var x1 = coords[s][1] * kx, y1 = coords[s][0] * ky, x2 = coords[s + 1][1] * kx, y2 = coords[s + 1][0] * ky;
      var parts = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / G));
      for (var k = 0; k < parts; k++) {
        var t0 = k / parts, t1 = (k + 1) / parts;
        var p = { s: s, t0: t0, t1: t1,
          x1: x1 + (x2 - x1) * t0, y1: y1 + (y2 - y1) * t0, x2: x1 + (x2 - x1) * t1, y2: y1 + (y2 - y1) * t1 };
        pieces.push(p);
        var cx0 = Math.floor((Math.min(p.x1, p.x2) - G) / G), cx1 = Math.floor((Math.max(p.x1, p.x2) + G) / G);
        var cy0 = Math.floor((Math.min(p.y1, p.y2) - G) / G), cy1 = Math.floor((Math.max(p.y1, p.y2) + G) / G);
        for (var cx = cx0; cx <= cx1; cx++) {
          for (var cy = cy0; cy <= cy1; cy++) {
            var key = cellKey(cx, cy), list = grid.get(key);
            if (list) list.push(p); else grid.set(key, [p]);
          }
        }
      }
    }

    var st = state.sites, along = new Float32Array(st.length), off = new Float32Array(st.length).fill(Infinity);
    var dLat = G / ky * 1.2, dLon = G / (111.32 * Math.cos(Math.max(Math.abs(minLat), Math.abs(maxLat)) * rad)) * 1.2;
    for (var j = 0; j < st.length; j++) {
      var sl = st[j].lat, so = st[j].lon;
      if (sl < minLat - dLat || sl > maxLat + dLat || so < minLon - dLon || so > maxLon + dLon) continue;
      var x = so * kx, y = sl * ky;
      var cand = grid.get(cellKey(Math.floor(x / G), Math.floor(y / G)));
      if (!cand) continue;
      var best = Infinity, bp = null, bt = 0;
      for (var q = 0; q < cand.length; q++) {
        var pc = cand[q], dx = pc.x2 - pc.x1, dy = pc.y2 - pc.y1, l2 = dx * dx + dy * dy;
        var t = l2 ? Math.max(0, Math.min(1, ((x - pc.x1) * dx + (y - pc.y1) * dy) / l2)) : 0;
        var ex = pc.x1 + dx * t - x, ey = pc.y1 + dy * t - y, d2 = ex * ex + ey * ey;
        if (d2 < best) { best = d2; bp = pc; bt = t; }
      }
      if (!bp || best > G * G * 1.3) continue;
      // Exact distance to the nearest route point (the flat projection is only used to find it).
      var T = bp.t0 + (bp.t1 - bp.t0) * bt, A = coords[bp.s], B = coords[bp.s + 1];
      var d = haversine(sl, so, A[0] + (B[0] - A[0]) * T, A[1] + (B[1] - A[1]) * T);
      if (d > G) continue;
      off[j] = d;
      along[j] = cum[bp.s] + (cum[bp.s + 1] - cum[bp.s]) * T;
    }
    return { along: along, off: off, lat0: lat0 };
  }

  // The corridor is drawn as a translucent line whose stroke is as wide as
  // the corridor (2 x distance) at the current zoom, so its edges are exactly
  // "distance km from the route" (within a few % across Spain's latitudes).
  function corridorWeight() {
    var mpp = 156543.03392 * Math.cos(routeLayers.lat0 * Math.PI / 180) / Math.pow(2, map.getZoom());
    return Math.max(2, 2 * state.corridor * 1000 / mpp);
  }
  function refreshCorridor() {
    if (routeLayers) routeLayers.corridor.setStyle({ weight: corridorWeight() });
  }
  map.on('zoomend', refreshCorridor);

  function pinIcon(letter) {
    return L.divIcon({ html: el('span', null, letter), className: 'route-pin', iconSize: [26, 26] });
  }

  function clearRouteLayers() {
    if (!routeLayers) return;
    ['corridor', 'line', 'a', 'b'].forEach(function (k) { routeLayers[k].remove(); });
    routeLayers = null;
  }

  function showRouteLayers(on) {
    if (routeLayers) {
      ['corridor', 'line', 'a', 'b'].forEach(function (k) {
        if (on) routeLayers[k].addTo(map); else routeLayers[k].remove();
      });
    }
    var wantAttr = on && !!state.route && !state.route.straight;
    if (wantAttr !== routeAttr) {
      if (wantAttr) map.attributionControl.addAttribution(ROUTE_ATTR);
      else map.attributionControl.removeAttribution(ROUTE_ATTR);
      routeAttr = wantAttr;
    }
  }

  function drawRoute(r) {
    clearRouteLayers();
    routeLayers = { lat0: r.lat0 };
    routeLayers.corridor = L.polyline(r.coords, {
      color: '#1e88e5', opacity: 0.16, weight: 2, lineCap: 'round', lineJoin: 'round', interactive: false, noClip: true
    });
    routeLayers.line = L.polyline(r.coords, {
      color: '#0d47a1', opacity: 0.9, weight: 4, dashArray: r.straight ? '10 8' : null, interactive: false
    });
    routeLayers.a = L.marker(r.coords[0], { icon: pinIcon('A'), interactive: false, keyboard: false, zIndexOffset: 900 });
    routeLayers.b = L.marker(r.coords[r.coords.length - 1], { icon: pinIcon('B'), interactive: false, keyboard: false, zIndexOffset: 900 });
    routeLayers.corridor.setStyle({ weight: corridorWeight() });
    showRouteLayers(state.mode === 'route');
  }

  function fmtDuration(min) {
    var h = Math.floor(min / 60), m = Math.round(min % 60);
    if (m === 60) { h += 1; m = 0; }
    return h ? h + ' h ' + m + ' min' : m + ' min';
  }

  function setRoute(r, a, b, reason) {
    var geo = analyseRoute(r.coords);
    state.route = { coords: r.coords, km: r.km, min: r.min, straight: r.straight, a: a, b: b,
      along: geo.along, off: geo.off, lat0: geo.lat0 };
    state.shown = { near: PAGE_SIZE, power: PAGE_SIZE };
    drawRoute(state.route);
    var info = $('route-info');
    info.hidden = false;
    info.classList.toggle('warn', r.straight);
    if (r.straight) {
      info.textContent = 'No se pudo obtener la ruta por carretera' + (reason ? ' (' + reason + ')' : '') +
        '. Se usa una línea recta de ' + nfKm0.format(r.km) + ' km: las distancias se miden respecto a esa línea, ' +
        'no a la carretera.';
      setStatus('Ruta aproximada en línea recta.', true);
    } else {
      info.textContent = a.label + ' → ' + b.label + ': ' + nfKm0.format(r.km) + ' km por carretera, unas ' +
        fmtDuration(r.min) + '.';
      setStatus('');
    }
    update({ fit: true });
  }

  function shortName(name) { return name.split(',').slice(0, 2).join(',').trim(); }

  function pickEnd(which, p) {
    ends[which] = { lat: p.lat, lon: p.lon, label: shortName(p.name) || p.name };
    $('route-' + which).value = ends[which].label;
    $('route-' + which + '-results').hidden = true;
    return ends[which];
  }

  // Resolve one endpoint from its text box: reuse the chosen place if the text
  // is unchanged, else geocode it (a list is shown when there are several).
  function resolveEnd(which) {
    var q = $('route-' + which).value.trim(), name = which === 'a' ? 'el origen' : 'el destino';
    if (ends[which] && ends[which].label === q) return Promise.resolve(ends[which]);
    ends[which] = null;
    if (q.length < 2) { setStatus('Indica ' + name + '.', true); return Promise.resolve(null); }
    return nominatim(q).then(function (res) {
      var box = $('route-' + which + '-results');
      box.replaceChildren();
      if (!res.length) { box.hidden = true; setStatus('No se encontró "' + q + '".', true); return null; }
      if (res.length === 1) return pickEnd(which, res[0]);
      res.forEach(function (p) {
        var li = el('li'), btn = el('button', null, p.name);
        btn.type = 'button';
        btn.addEventListener('click', function () { pickEnd(which, p); submitRoute(); });
        li.appendChild(btn);
        box.appendChild(li);
      });
      box.hidden = false;
      setStatus('Elige ' + name + ':');
      return null;
    });
  }

  var routeBusy = false;
  function submitRoute() {
    if (!state.sites.length || routeBusy) return;
    routeBusy = true;
    var a;
    resolveEnd('a').then(function (pa) {
      a = pa;
      return a ? resolveEnd('b') : null;
    }).then(function (b) {
      if (!a || !b) return;
      if (haversine(a.lat, a.lon, b.lat, b.lon) < 1) { setStatus('El origen y el destino son el mismo lugar.', true); return; }
      setStatus('Calculando ruta…');
      return fetchRoute(a, b).then(function (r) {
        setRoute(r, a, b);
      }, function (err) {
        setRoute(straightRoute(a, b), a, b, err && err.name === 'AbortError' ? 'sin respuesta' : (err && err.message) || '');
      });
    }).catch(function () {
      setStatus('La búsqueda de localidades no está disponible ahora mismo.', true);
    }).then(function () { routeBusy = false; });
  }

  $('route-form').addEventListener('submit', function (e) { e.preventDefault(); submitRoute(); });
  $('route-a-me').addEventListener('click', function () {
    function useHere(lat, lon) {
      ends.a = { lat: lat, lon: lon, label: 'Mi ubicación' };
      $('route-a').value = 'Mi ubicación';
      $('route-a-results').hidden = true;
      setStatus('Origen: tu ubicación.');
    }
    if (state.pos) { useHere(state.pos.lat, state.pos.lon); return; }
    if (!('geolocation' in navigator)) { setStatus('Tu navegador no permite obtener la ubicación.', true); return; }
    setStatus('Obteniendo ubicación…');
    navigator.geolocation.getCurrentPosition(function (p) {
      useHere(p.coords.latitude, p.coords.longitude);
    }, function () {
      setStatus('No se pudo obtener tu ubicación. Escribe la localidad de salida.', true);
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  });

  // "Elegir en el mapa" for the destination: the next tap on the map sets it,
  // and the route is searched straight away if the origin is filled in.
  var MAP_POINT = 'Punto del mapa';
  function setPickingDest(on) {
    state.pickingDest = on;
    $('route-b-map').setAttribute('aria-pressed', on ? 'true' : 'false');
    $('map').classList.toggle('picking', on || state.picking);
    if (on) {
      setStatus('Toca el mapa para elegir el destino.');
      $('map').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
  function pickDestOnMap(lat, lon) {
    ends.b = { lat: lat, lon: lon, label: MAP_POINT };
    $('route-b').value = MAP_POINT;
    $('route-b-results').hidden = true;
    setPickingDest(false);
    if ($('route-a').value.trim()) submitRoute();
    else setStatus('Destino elegido en el mapa. Indica el origen y pulsa «Buscar ruta».');
  }
  $('route-b-map').addEventListener('click', function () { setPickingDest(!state.pickingDest); });

  function computeRoute() {
    var r = state.route, eff = state.eff, cnt = state.cnt, w = state.corridor, inR = [];
    for (var i = 0; i < eff.length; i++) if (eff[i] && r.off[i] <= w) inR.push(i);
    // "En orden de ruta": from the origin forwards, from the destination
    // backwards, or closest to the halfway point first (on either side).
    var half = r.km / 2, along = r.along, order;
    if (state.routeStart === 'dest') order = function (a, b) { return along[b] - along[a]; };
    else if (state.routeStart === 'half') {
      order = function (a, b) { return (Math.abs(along[a] - half) - Math.abs(along[b] - half)) || (along[a] - along[b]); };
    } else order = function (a, b) { return along[a] - along[b]; };
    state.near = inR.slice().sort(order);
    state.power = inR.slice().sort(function (a, b) {
      return (eff[b] - eff[a]) || (cnt[b] - cnt[a]) || (r.along[a] - r.along[b]);
    });
    state.inR = new Set(inR);
    state.fallback = [];
  }

  function setMode(mode) {
    state.mode = mode;
    savePrefs();
    $('mode-near').hidden = mode !== 'near';
    $('mode-route').hidden = mode !== 'route';
    document.querySelector('input[name="mode"][value="' + mode + '"]').checked = true;
    if (radiusCircle) { if (mode === 'near') radiusCircle.addTo(map); else radiusCircle.remove(); }
    showRouteLayers(mode === 'route');
    setPickingDest(false);
    if (mode === 'near') setPicking(false);
    setStatus('');
    state.shown = { near: PAGE_SIZE, power: PAGE_SIZE };
    update({ fit: true });
  }
  document.querySelectorAll('input[name="mode"]').forEach(function (r) {
    r.addEventListener('change', function () { setMode(r.value); });
  });
  $('corridor').addEventListener('input', function () {
    state.corridor = parseInt(this.value, 10);
    $('corridor-val').textContent = state.corridor + ' km';
    state.shown = { near: PAGE_SIZE, power: PAGE_SIZE };
    refreshCorridor();
    update();
  });
  $('corridor').addEventListener('change', savePrefs);
  document.querySelectorAll('input[name="rstart"]').forEach(function (r) {
    r.addEventListener('change', function () {
      state.routeStart = r.value;
      savePrefs();
      state.shown = { near: PAGE_SIZE, power: PAGE_SIZE };
      update();
    });
  });

  // ------------------------------------------------------------------ map caption
  function filterSummary() {
    var parts = [];
    parts.push(state.chips.length ? state.chips.map(function (c) { return CHIP_LABEL[c]; }).join(', ') : 'Todos los conectores');
    if (state.minKw) parts.push('≥' + state.minKw + ' kW');
    if (state.ops.length) parts.push(state.ops.length === 1 ? state.ops[0] : state.ops.length + ' operadores');
    if (state.mode === 'route') parts.unshift('Ruta ±' + state.corridor + ' km');
    return parts.join(' · ');
  }

  var Caption = L.Control.extend({
    options: { position: 'topright' },
    onAdd: function () {
      var div = el('div', 'map-cap');
      L.DomEvent.disableClickPropagation(div);
      return div;
    }
  });
  var caption = new Caption().addTo(map);
  function updateCaption() {
    var div = caption.getContainer();
    var n = state.eff ? state.eff.reduce(function (a, v) { return a + (v > 0 ? 1 : 0); }, 0) : 0;
    div.textContent = filterSummary();
    div.title = nfInt.format(n) + ' puntos de recarga en el mapa';
  }

  // ------------------------------------------------------------------ controls
  function syncChips() {
    document.querySelectorAll('#conn-chips .chip').forEach(function (b) {
      b.setAttribute('aria-pressed', String(state.chips.indexOf(b.dataset.conn) >= 0));
    });
    $('conn-hint').textContent = state.chips.length ? '' : 'Ninguno marcado: se muestran todos los conectores.';
  }

  function syncOpsSummary() {
    var n = state.ops.length;
    $('ops-summary').textContent = !n ? 'todos' : n === 1 ? state.ops[0] : n + ' seleccionados';
  }

  function buildOpsList() {
    var counts = new Map();
    state.sites.forEach(function (s) { counts.set(s.op, (counts.get(s.op) || 0) + 1); });
    // Drop saved operators that no longer exist in the data.
    state.ops = state.ops.filter(function (o) { return counts.has(o); });
    var names = Array.from(counts.keys()).sort(function (a, b) {
      return (counts.get(b) - counts.get(a)) || a.localeCompare(b, 'es');
    });
    var ul = $('ops-list');
    ul.replaceChildren();
    names.forEach(function (name) {
      var li = el('li'), lab = el('label'), cb = el('input');
      cb.type = 'checkbox';
      cb.value = name;
      cb.checked = state.ops.indexOf(name) >= 0;
      cb.addEventListener('change', function () {
        var set = new Set(state.ops);
        if (cb.checked) set.add(name); else set.delete(name);
        state.ops = Array.from(set);
        syncOpsSummary();
        savePrefs();
        update({ filter: true });
      });
      lab.appendChild(cb);
      lab.appendChild(el('span', 'op-name', name));
      lab.appendChild(el('span', 'op-n', nfInt.format(counts.get(name))));
      li.appendChild(lab);
      li.dataset.q = name.toLowerCase();
      ul.appendChild(li);
    });
    syncOpsSummary();
  }

  $('ops-q').addEventListener('input', function () {
    var q = this.value.trim().toLowerCase();
    $('ops-list').querySelectorAll('li').forEach(function (li) {
      li.hidden = q && li.dataset.q.indexOf(q) < 0;
    });
  });
  $('ops-clear').addEventListener('click', function () {
    state.ops = [];
    $('ops-list').querySelectorAll('input').forEach(function (cb) { cb.checked = false; });
    syncOpsSummary();
    savePrefs();
    update({ filter: true });
  });

  document.querySelectorAll('#conn-chips .chip').forEach(function (b) {
    b.addEventListener('click', function () {
      var c = b.dataset.conn, i = state.chips.indexOf(c);
      if (i >= 0) state.chips.splice(i, 1); else state.chips.push(c);
      state.chips.sort(function (x, y) { return Object.keys(CHIP_CODES).indexOf(x) - Object.keys(CHIP_CODES).indexOf(y); });
      syncChips();
      savePrefs();
      state.shown = { near: PAGE_SIZE, power: PAGE_SIZE };
      update({ filter: true });
    });
  });
  document.querySelectorAll('input[name="minkw"]').forEach(function (r) {
    r.addEventListener('change', function () {
      state.minKw = parseInt(r.value, 10);
      savePrefs();
      state.shown = { near: PAGE_SIZE, power: PAGE_SIZE };
      update({ filter: true });
    });
  });
  $('radius').addEventListener('input', function () {
    state.radius = parseInt(this.value, 10);
    $('radius-val').textContent = state.radius + ' km';
    state.shown = { near: PAGE_SIZE, power: PAGE_SIZE };
    update();
  });
  $('radius').addEventListener('change', function () { savePrefs(); update({ fit: true }); });
  $('btn-gps').addEventListener('click', locate);
  $('btn-pick').addEventListener('click', function () { setPicking(!state.picking); });
  $('tab-near').addEventListener('click', function () { setTab('near'); });
  $('tab-power').addEventListener('click', function () { setTab('power'); });

  function syncControls() {
    syncChips();
    document.querySelector('input[name="minkw"][value="' + state.minKw + '"]').checked = true;
    $('radius').value = state.radius;
    $('radius-val').textContent = state.radius + ' km';
    $('corridor').value = state.corridor;
    $('corridor-val').textContent = state.corridor + ' km';
    document.querySelector('input[name="mode"][value="' + state.mode + '"]').checked = true;
    document.querySelector('input[name="rstart"][value="' + state.routeStart + '"]').checked = true;
    $('mode-near').hidden = state.mode !== 'near';
    $('mode-route').hidden = state.mode !== 'route';
    syncOpsSummary();
  }

  // ------------------------------------------------------------------ boot
  function showUpdated(iso) {
    var u = $('updated'), t = new Date(iso);
    if (isNaN(t)) { u.textContent = 'Fecha de los datos desconocida'; return; }
    var txt = new Intl.DateTimeFormat('es-ES', {
      dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid'
    }).format(t);
    var stale = Date.now() - t.getTime() > STALE_MS;
    u.textContent = 'Datos actualizados: ' + txt + (stale ? ' (pueden no estar al día)' : '');
    u.classList.toggle('stale', stale);
  }

  loadPrefs();
  syncControls();
  renderLists();

  fetch(DATA_URL, { cache: 'no-cache' })
    .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function (data) {
      if (!data || !Array.isArray(data.s) || !data.s.length) throw new Error('datos vacíos');
      state.sites = data.s;
      showUpdated(data.updated);
      buildOpsList();
      buildMarkers();
      update({ filter: true });
      if (state.mode === 'near') locate();
    })
    .catch(function (err) {
      var u = $('updated');
      u.textContent = 'No se pudieron cargar los puntos de recarga (' + err.message + ').';
      u.classList.add('error');
    });
})();
