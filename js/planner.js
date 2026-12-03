(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const STATIC_GTFS_ROOT = new URL('../data/gtfs/static/', document.currentScript && document.currentScript.src || document.baseURI).href;
  let localGtfsBundlePromise = null;
  const SAVED_KEY = 'at-planner-saved-places-v1';
  const RECENT_KEY = 'at-planner-recent-journeys-v1';
  const PROFILE_KEY = 'at-planner-vehicle-profile-v1';
  const PREFERENCES_KEY = 'at-planner-preferences-v1';
  const routeGeometryRequests = new WeakSet();

  const state = {
    timeMode: 'depart',
    selectedRoute: '',
    routes: [],
    hasSearched: false,
    searchPending: false,
    planSequence: 0,
    defaultTimeValue: '',
    searchController: null,
    planTimer: 0,
    liveStatus: {
      loading: false,
      alertsAvailable: false,
      updatesAvailable: false,
      alerts: [],
      tripUpdates: new Map(),
      vehicles: new Map(),
      vehiclesAvailable: false,
      refreshedAt: 0,
      feedTimestamp: 0
    },
    staticGtfsPromise: null,
    staticGtfs: null,
    scheduleIndexPromise: null,
    scheduleIndex: null,
    activeTripCache: new Map(),
    staticShapesPromise: null,
    staticShapesText: null,
    stopsByDate: new Map(),
    routeCatalogPromise: null,
    routeCatalog: null,
    mapPlacesPromise: null,
    tripTimesCache: new Map(),
    tripInfoCache: new Map(),
    tripShapeCache: new Map(),
    routedGeometryCache: new Map(),
    bundledShapesPromise: null,
    suggestions: {origin: [], destination: []},
    searchSequence: {origin: 0, destination: 0},
    searchTimer: {origin: 0, destination: 0},
    requestController: {origin: null, destination: null},
    activeField: 'destination',
    places: {
      origin: {name: 'Waitematā Station (Britomart)', lat: -36.84431, lng: 174.76869, kind: 'place'},
      destination: {name: 'Auckland University of Technology', lat: -36.852, lng: 174.768, kind: 'place'}
    },
    mapPickTarget: '',
    map: null,
    mapLines: [],
    mapMarkers: [],
    mapBounds: null,
    savedPlaces: loadSavedPlaces(),
    recentSearches: loadRecentSearches(),
    toastTimer: 0,
    geocodeLastRequest: 0
  };

  function loadSavedPlaces() {
    try {
      const value = JSON.parse(localStorage.getItem(SAVED_KEY) || '[]');
      return Array.isArray(value) ? value.filter(place => place && place.name && Number.isFinite(Number(place.lat)) && Number.isFinite(Number(place.lng))).slice(0, 8) : [];
    } catch { return []; }
  }
  function loadRecentSearches() {
    try {
      const value = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      const validPlace = place => place && place.name && Number.isFinite(Number(place.lat)) && Number.isFinite(Number(place.lng));
      return Array.isArray(value) ? value.filter(item => validPlace(item && item.origin) && validPlace(item && item.destination)).slice(0, 5) : [];
    } catch { return []; }
  }
  function text(value) { return String(value == null ? '' : value); }
  function escapeHtml(value) {
    return text(value).replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
  }
  function nzDate(date = new Date()) {
    const values = new Intl.DateTimeFormat('en-NZ', {timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(date);
    const part = key => values.find(item => item.type === key).value;
    return part('year') + '-' + part('month') + '-' + part('day');
  }
  function setDefaultTime() {
    const now = new Date();
    now.setMinutes(Math.ceil(now.getMinutes() / 5) * 5, 0, 0);
    const date = nzDate(now);
    const time = new Intl.DateTimeFormat('en-GB', {timeZone: 'Pacific/Auckland', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(now);
    state.defaultTimeValue = date + 'T' + time;
    $('#travel-time').value = state.defaultTimeValue;
  }
  function refreshStaleDefaultTime() {
    const field = $('#travel-time');
    if (!state.defaultTimeValue || field.value !== state.defaultTimeValue) return false;
    const selected = new Date(field.value).getTime();
    if (!Number.isFinite(selected) || selected >= Date.now() - 60000) return false;
    setDefaultTime();
    return true;
  }
  function attrs(item) { return item && item.attributes ? Object.assign({id: item.id}, item.attributes) : item || {}; }
  function records(json) {
    if (Array.isArray(json)) return json;
    if (json && Array.isArray(json.data)) return json.data;
    if (json && Array.isArray(json.elements)) return json.elements;
    if (json && Array.isArray(json.response)) return json.response;
    return [];
  }
  function normalizeStop(item) {
    const stop = attrs(item);
    return {
      id: stop.stop_id || item.id || '',
      name: stop.stop_name || stop.stopName || 'Unnamed stop',
      code: stop.stop_code || stop.stopCode || '',
      platform: stop.platform_code || '',
      lat: Number(stop.stop_lat ?? stop.lat),
      lng: Number(stop.stop_lon ?? stop.lng),
      locationType: Number(stop.location_type ?? 0),
      parent: stop.parent_station || '',
      wheelchairBoarding: Number(stop.wheelchair_boarding ?? 0),
      vehicleType: Number(stop.vehicle_type ?? -1),
      kind: 'stop'
    };
  }
  function sleep(ms) { return new Promise(resolve => window.setTimeout(resolve, ms)); }
  function normalizedSearchText(value) {
    return text(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function loadMapPlaceIndex() {
    if (state.mapPlacesPromise) return state.mapPlacesPromise;
    state.mapPlacesPromise = Promise.all(['recreation', 'culture'].map(async category => {
      const bundledPayload = window.MAP_BACKUPS && window.MAP_BACKUPS[category];
      if (bundledPayload) return {category, payload: bundledPayload};
      const response = await fetch('data/map-backups/' + category + '.json', {headers: {Accept: 'application/json'}});
      if (!response.ok) throw new Error('Auckland map locations are unavailable.');
      return {category, payload: await response.json()};
    })).then(sources => {
      const places = new Map();
      sources.forEach(({category, payload}) => {
        records(payload).forEach(item => {
          const tags = item.tags || {};
          const lat = Number(item.lat ?? (item.center && item.center.lat));
          const lng = Number(item.lon ?? (item.center && item.center.lon));
          const name = tags['name:en'] || tags.name || tags.official_name;
          if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
          const aliases = [tags.name, tags['name:en'], tags['name:mi'], tags.alt_name, tags.official_name]
            .filter(Boolean).flatMap(value => String(value).split(';').map(part => part.trim())).filter(Boolean);
          const key = normalizedSearchText(name) + '|' + lat.toFixed(5) + '|' + lng.toFixed(5);
          places.set(key, {
            name: String(name), aliases, lat, lng, kind: 'place',
            context: (category === 'recreation' ? 'Parks and recreation' : 'Culture and learning') + ' · Auckland map'
          });
        });
      });
      return [...places.values()];
    }).catch(error => {
      state.mapPlacesPromise = null;
      console.warn('Saved map locations unavailable', error);
      return [];
    });
    return state.mapPlacesPromise;
  }
  function findMapPlaceMatches(places, query) {
    const normalized = normalizedSearchText(query);
    const words = normalized.split(' ').filter(Boolean);
    if (!words.length) return [];
    return places.map(place => {
      const searchable = normalizedSearchText([place.name, ...place.aliases].join(' '));
      if (!words.every(word => searchable.includes(word))) return null;
      const name = normalizedSearchText(place.name);
      const rank = name === normalized ? 0 : name.startsWith(normalized) ? 1 : searchable.startsWith(normalized) ? 2 : 3;
      return {place, rank};
    }).filter(Boolean).sort((a, b) => a.rank - b.rank || a.place.name.localeCompare(b.place.name, 'en-NZ'))
      .slice(0, 6).map(result => result.place);
  }
  async function findPlaces(query, signal, field, currentSequence) {
    const numeric = /^\d+$/.test(query.trim());
    let stops = [];
    let stopSearchFailed = false;
    try {
      const gtfs = await loadStaticGtfs();
      const normalizedQuery = normalizedSearchText(query);
      stops = gtfs.stops.filter(stop => numeric
        ? String(stop.code || '').startsWith(query.trim())
        : normalizedSearchText(stop.name).includes(normalizedQuery));
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      stopSearchFailed = true;
    }
    if (signal.aborted || currentSequence !== state.searchSequence[field]) return [];

    const mapPlaces = findMapPlaceMatches(await loadMapPlaceIndex(), query);
    const stopPlaces = stops.map(stop => Object.assign({}, stop, {
      context: [stop.code && 'Stop ' + stop.code, stop.platform && 'Platform ' + stop.platform, 'Auckland Transport'].filter(Boolean).join(' · ')
    }));
    const mergePlaces = (...groups) => {
      const unique = new Map();
      groups.flat().forEach(place => {
        if (!Number.isFinite(Number(place.lat)) || !Number.isFinite(Number(place.lng))) return;
        const key = normalizedSearchText(place.name) + '|' + Number(place.lat).toFixed(4) + '|' + Number(place.lng).toFixed(4);
        if (!unique.has(key)) unique.set(key, place);
      });
      return [...unique.values()].slice(0, 8);
    };
    const localMatches = mergePlaces(stopPlaces, mapPlaces);
    if (localMatches.length >= 6) return localMatches;

    const wait = Math.max(0, 1100 - (Date.now() - state.geocodeLastRequest));
    if (wait) await sleep(wait);
    if (signal.aborted) throw new DOMException('Search cancelled', 'AbortError');
    state.geocodeLastRequest = Date.now();
    const geo = new URL('https://nominatim.openstreetmap.org/search');
    geo.searchParams.set('format', 'jsonv2');
    geo.searchParams.set('countrycodes', 'nz');
    geo.searchParams.set('limit', '6');
    geo.searchParams.set('viewbox', '174.4,-36.3,175.6,-37.5');
    geo.searchParams.set('q', query + ' Auckland');
    let matches;
    try {
      const response = await fetch(geo, {headers: {Accept: 'application/json', 'Accept-Language': 'en-NZ'}, signal, referrerPolicy: 'strict-origin-when-cross-origin'});
      if (!response.ok) throw new Error('Place search is temporarily unavailable.');
      matches = await response.json();
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      if (localMatches.length) return localMatches;
      throw new Error(stopSearchFailed ? 'Local Auckland Transport stop data and place search are temporarily unavailable.' : 'Place search is temporarily unavailable.');
    }
    const geocoded = matches.slice(0, 6).map(place => ({
      name: place.name || place.display_name.split(',')[0],
      context: place.display_name,
      lat: Number(place.lat), lng: Number(place.lon), kind: 'place'
    }));
    return mergePlaces(localMatches, geocoded);
  }

  function showSuggestions(field, items, status = '') {
    const root = $('#' + field + '-suggestions');
    state.suggestions[field] = items;
    if (!items.length && !status) {
      root.hidden = true;
      $('#' + field + '-input').setAttribute('aria-expanded', 'false');
      return;
    }
    const markup = items.map((item, index) => {
      const subtitle = item.kind === 'stop'
        ? [item.code && 'Stop ' + item.code, item.platform && 'Platform ' + item.platform, 'Auckland Transport'].filter(Boolean).join(' · ')
        : 'Place · OpenStreetMap';
      const icon = item.kind === 'stop'
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 17V6.5C5 5.1 6.1 4 7.5 4h9C17.9 4 19 5.1 19 6.5V17M5 10h14M7 17v2m10-2v2"/><circle cx="8" cy="14" r=".8"/><circle cx="16" cy="14" r=".8"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/></svg>';
      return '<button class="suggestion-option" type="button" role="option" data-suggestion="' + index + '"><span class="suggestion-icon">' + icon + '</span><span><strong>' + escapeHtml(item.name) + '</strong><small>' + escapeHtml(item.context || subtitle) + '</small></span></button>';
    }).join('');
    root.innerHTML = (markup || '') + (status ? '<p class="suggestion-status" role="status">' + escapeHtml(status) + '</p>' : '');
    root.hidden = false;
    $('#' + field + '-input').setAttribute('aria-expanded', 'true');
  }

  function startSearch(field, query) {
    window.clearTimeout(state.searchTimer[field]);
    if (state.requestController[field]) state.requestController[field].abort();
    const value = query.trim();
    if (value.length < 2) { showSuggestions(field, []); return; }
    const sequence = ++state.searchSequence[field];
    state.searchTimer[field] = window.setTimeout(async () => {
      const controller = new AbortController();
      state.requestController[field] = controller;
      showSuggestions(field, [], 'Searching stops and places…');
      try {
        const results = await findPlaces(value, controller.signal, field, sequence);
        if (sequence !== state.searchSequence[field] || controller.signal.aborted || $('#' + field + '-input').value.trim() !== value) return;
        showSuggestions(field, results, results.length ? '' : 'No matching stop or place found. Try a nearby station or street.');
      } catch (error) {
        if (error.name === 'AbortError' || sequence !== state.searchSequence[field]) return;
        showSuggestions(field, [], error.message || 'Place search is temporarily unavailable.');
      }
    }, 360);
  }

  function setPlace(field, place, fillName = true) {
    if (!place || !['origin', 'destination'].includes(field)) return;
    state.places[field] = {id: place.id ? String(place.id) : '', name: text(place.name), lat: Number(place.lat), lng: Number(place.lng), kind: place.kind || 'place'};
    if (fillName) $('#' + field + '-input').value = place.name;
    showSuggestions(field, []);
    refreshMap();
    if (state.hasSearched) updateTime();
  }
  function closeSuggestions(field) {
    const root = $('#' + field + '-suggestions');
    root.hidden = true;
    $('#' + field + '-input').setAttribute('aria-expanded', 'false');
  }

  function parseCsv(content) {
    const source = String(content || '').replace(/^\uFEFF/, '');
    const rows = [];
    let row = [], field = '', quoted = false;
    const pushField = () => { row.push(field); field = ''; };
    for (let index = 0; index < source.length; index++) {
      const character = source[index];
      if (quoted) {
        if (character === '"' && source[index + 1] === '"') { field += '"'; index++; }
        else if (character === '"') quoted = false;
        else field += character;
      } else if (character === '"' && !field) quoted = true;
      else if (character === ',') pushField();
      else if (character === '\n' || character === '\r') {
        if (character === '\r' && source[index + 1] === '\n') index++;
        pushField();
        if (row.some(value => value !== '')) rows.push(row);
        row = [];
      } else field += character;
    }
    if (field || row.length) {
      pushField();
      if (row.some(value => value !== '')) rows.push(row);
    }
    const headers = rows.shift() || [];
    return rows.map(values => Object.fromEntries(headers.map((header, index) => [header, values[index] || ''])));
  }
  async function fetchStaticText(file) {
    const response = await fetch(STATIC_GTFS_ROOT + file, {headers: {Accept: 'text/plain, application/json'}});
    if (!response.ok) throw new Error('Could not load local Auckland Transport data file ' + file + '.');
    return response.text();
  }
  function loadLocalGtfsBundle() {
    if (!localGtfsBundlePromise) {
      localGtfsBundlePromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = new URL('local-bundle.js', STATIC_GTFS_ROOT).href;
        script.onload = () => window.AT_LOCAL_GTFS_BUNDLE
          ? resolve(window.AT_LOCAL_GTFS_BUNDLE)
          : reject(new Error('The local GTFS bundle did not initialize.'));
        script.onerror = () => reject(new Error('Could not load data/gtfs/static/local-bundle.js.'));
        document.head.append(script);
      }).catch(error => {
        localGtfsBundlePromise = null;
        throw error;
      });
    }
    return localGtfsBundlePromise;
  }
  function localGtfsLoadMessage(error) {
    if (window.location.protocol === 'file:') {
      return 'The local timetable bundle could not be loaded. Keep data/gtfs/static/local-bundle.js with the planner and preserve the project folders when opening it as a file.' +
        (error && error.message ? ' (' + error.message + ')' : '');
    }
    const detail = error && error.message ? ' (' + error.message + ')' : '';
    return 'The local Auckland Transport timetable could not be loaded. Check that data/gtfs/static/ is available beside planner.html.' + detail;
  }
  function loadStaticGtfs() {
    if (!state.staticGtfsPromise) {
      const loadedTables = window.location.protocol === 'file:'
        ? loadLocalGtfsBundle().then(bundle => {
          const loaded = [bundle.manifest,
            parseCsv(bundle.tables['stops.txt']), parseCsv(bundle.tables['routes.txt']),
            parseCsv(bundle.tables['trips.txt']), parseCsv(bundle.tables['calendar.txt']),
            parseCsv(bundle.tables['calendar_dates.txt'])];
          bundle.tables = {};
          return loaded;
        })
        : Promise.all([
          fetchStaticText('manifest.json').then(JSON.parse),
          fetchStaticText('stops.txt').then(parseCsv),
          fetchStaticText('routes.txt').then(parseCsv),
          fetchStaticText('trips.txt').then(parseCsv),
          fetchStaticText('calendar.txt').then(parseCsv),
          fetchStaticText('calendar_dates.txt').then(parseCsv)
        ]);
      state.staticGtfsPromise = loadedTables.then(([manifest, stopRows, routeRows, tripRows, calendarRows, exceptionRows]) => {
        if (Number(manifest.schemaVersion) !== 1) throw new Error('The local GTFS index version is not supported.');
        if (stopRows.length !== Number(manifest.stopCount) || tripRows.length !== Number(manifest.tripCount)) {
          throw new Error('The local GTFS tables do not match their index. Rebuild the local GTFS assets.');
        }
        const stops = stopRows.map(normalizeStop);
        const routes = new Map(routeRows.map(route => [route.route_id, route]));
        const tripsById = new Map(tripRows.map(trip => [trip.trip_id, trip]));
        const stopIndexById = new Map(stops.map((stop, index) => [stop.id, index]));
        const tripIndexById = new Map(tripRows.map((trip, index) => [trip.trip_id, index]));
        const calendarsByService = new Map(calendarRows.map(calendar => [calendar.service_id, calendar]));
        const exceptionsByDate = new Map();
        exceptionRows.forEach(exception => {
          if (!exceptionsByDate.has(exception.date)) exceptionsByDate.set(exception.date, new Map());
          exceptionsByDate.get(exception.date).set(exception.service_id, Number(exception.exception_type));
        });
        const gtfs = {manifest, stops, routes, trips: tripRows, tripsById, stopIndexById,
          tripIndexById, calendarsByService, exceptionsByDate};
        state.staticGtfs = gtfs;
        return gtfs;
      }).catch(error => {
        state.staticGtfsPromise = null;
        throw error;
      });
    }
    return state.staticGtfsPromise;
  }
  function dateToGtfs(date) { return String(date || '').replace(/-/g, ''); }
  function formatGtfsDate(value) {
    const date = String(value || '');
    return date.length === 8 ? date.slice(6, 8) + ' ' + ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(date.slice(4, 6)) - 1] + ' ' + date.slice(0, 4) : date;
  }
  function ensureFeedDate(date, manifest) {
    const selected = dateToGtfs(date);
    if (!/^\d{8}$/.test(selected) || selected < manifest.feedStartDate || selected > manifest.feedEndDate) {
      throw new Error('The local Auckland Transport timetable covers ' + formatGtfsDate(manifest.feedStartDate) +
        ' to ' + formatGtfsDate(manifest.feedEndDate) + '. Choose a date in that range or update the local GTFS files.');
    }
  }
  function loadStopCatalog(date) {
    if (state.stopsByDate.has(date)) return state.stopsByDate.get(date);
    const promise = loadStaticGtfs().then(gtfs => {
      ensureFeedDate(date, gtfs.manifest);
      const selected = dateToGtfs(date);
      return gtfs.stops.filter(stop => (!stop.start_date || stop.start_date <= selected) && (!stop.end_date || stop.end_date >= selected));
    });
    state.stopsByDate.set(date, promise);
    promise.catch(() => state.stopsByDate.delete(date));
    while (state.stopsByDate.size > 2) state.stopsByDate.delete(state.stopsByDate.keys().next().value);
    return promise;
  }
  function liveVehiclesForRoute() { return []; }
  function renderLiveServiceInfo() {
    const title = $('#live-service-title'), copy = $('#live-service-copy');
    if (!title || !copy) return;
    title.textContent = 'Local timetable mode';
    copy.textContent = 'Scheduled journeys use the local Auckland Transport GTFS copy. Live alerts, delays and vehicle positions are not loaded.';
  }
  function activeTripsForDate(date, gtfs) {
    if (state.activeTripCache.has(date)) return state.activeTripCache.get(date);
    const selected = dateToGtfs(date);
    ensureFeedDate(date, gtfs.manifest);
    const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
    const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const exceptions = gtfs.exceptionsByDate.get(selected) || new Map();
    const active = new Uint8Array(gtfs.trips.length);
    gtfs.trips.forEach((trip, index) => {
      const exception = exceptions.get(trip.service_id);
      if (exception === 1) { active[index] = 1; return; }
      if (exception === 2) return;
      const calendar = gtfs.calendarsByService.get(trip.service_id);
      if (calendar && calendar[dayNames[weekday]] === '1' && calendar.start_date <= selected && calendar.end_date >= selected) active[index] = 1;
    });
    state.activeTripCache.set(date, active);
    while (state.activeTripCache.size > 4) state.activeTripCache.delete(state.activeTripCache.keys().next().value);
    return active;
  }
  async function decompressStaticGzip(file) {
    if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot open the compressed local GTFS data. Use an up-to-date browser.');
    let response, bundledAsset = null;
    if (window.location.protocol === 'file:') {
      const bundle = await loadLocalGtfsBundle();
      const encoded = bundle.assets[file];
      if (!encoded) throw new Error('The local GTFS bundle is missing ' + file + '.');
      const binary = atob(encoded), bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
      response = new Response(bytes);
      bundledAsset = bundle;
    } else {
      response = await fetch(STATIC_GTFS_ROOT + file, {headers: {Accept: 'application/octet-stream'}});
      if (!response.ok) throw new Error('Could not load local Auckland Transport data file ' + file + '.');
    }
    const buffer = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    if (bundledAsset) {
      delete bundledAsset.assets[file];
      if (!Object.keys(bundledAsset.assets).length) {
        window.AT_LOCAL_GTFS_BUNDLE = null;
        localGtfsBundlePromise = null;
      }
    }
    return buffer;
  }
  function loadScheduleIndex() {
    if (!state.scheduleIndexPromise) {
      state.scheduleIndexPromise = Promise.all([
        loadStaticGtfs(),
        loadStaticGtfs().then(gtfs => decompressStaticGzip(gtfs.manifest.stopTimesFile))
      ]).then(([gtfs, buffer]) => {
        const view = new DataView(buffer), decoder = new TextDecoder();
        const magic = decoder.decode(new Uint8Array(buffer, 0, 8));
        const stopCount = view.getUint32(8, true), tripCount = view.getUint32(12, true);
        const rowCount = view.getUint32(16, true), headsignCount = view.getUint32(20, true);
        const headsignLength = view.getUint32(24, true), rowOffset = 28 + headsignLength;
        if (magic !== 'ATGTFS1\0' || stopCount !== gtfs.stops.length || tripCount !== gtfs.trips.length ||
            rowCount !== Number(gtfs.manifest.stopTimeCount) || rowOffset + rowCount * 16 !== buffer.byteLength) {
          throw new Error('The local stop-time index is incomplete or does not match this GTFS feed. Rebuild the local GTFS assets.');
        }
        const headsigns = JSON.parse(decoder.decode(new Uint8Array(buffer, 28, headsignLength)));
        if (headsigns.length !== headsignCount) throw new Error('The local stop-time index has an invalid headsign table.');
        const tripOffsets = new Uint32Array(tripCount + 1), stopOffsets = new Uint32Array(stopCount + 1);
        for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
          const offset = rowOffset + rowIndex * 16;
          const tripIndex = view.getUint16(offset, true), stopIndex = view.getUint16(offset + 2, true);
          if (tripIndex >= tripCount || stopIndex >= stopCount) throw new Error('The local stop-time index contains an invalid trip or stop.');
          tripOffsets[tripIndex + 1]++;
          stopOffsets[stopIndex + 1]++;
        }
        for (let index = 0; index < tripCount; index++) tripOffsets[index + 1] += tripOffsets[index];
        for (let index = 0; index < stopCount; index++) stopOffsets[index + 1] += stopOffsets[index];
        const tripRows = new Uint32Array(rowCount), stopRows = new Uint32Array(rowCount);
        const tripCursor = tripOffsets.slice(0, tripCount), stopCursor = stopOffsets.slice(0, stopCount);
        for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
          const offset = rowOffset + rowIndex * 16;
          tripRows[tripCursor[view.getUint16(offset, true)]++] = rowIndex;
          stopRows[stopCursor[view.getUint16(offset + 2, true)]++] = rowIndex;
        }
        const index = {buffer, view, rowOffset, rowCount, headsigns, tripOffsets, stopOffsets, tripRows, stopRows};
        state.scheduleIndex = index;
        return index;
      }).catch(error => {
        state.scheduleIndexPromise = null;
        throw error;
      });
    }
    return state.scheduleIndexPromise;
  }
  function formatGtfsTime(seconds) {
    const value = Math.max(0, Number(seconds) || 0);
    const hour = Math.floor(value / 3600), minute = Math.floor(value % 3600 / 60), second = Math.floor(value % 60);
    return String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0') + ':' + String(second).padStart(2, '0');
  }
  function loadRouteCatalog() {
    if (!state.routeCatalogPromise) {
      state.routeCatalogPromise = loadStaticGtfs().then(gtfs => gtfs.routes);
      state.routeCatalogPromise.catch(() => { state.routeCatalogPromise = null; });
    }
    return state.routeCatalogPromise;
  }
  function tripTimes(tripId) {
    if (state.tripTimesCache.has(tripId)) return state.tripTimesCache.get(tripId);
    const pending = Promise.all([loadStaticGtfs(), loadScheduleIndex()]).then(([gtfs, index]) => {
      const tripIndex = gtfs.tripIndexById.get(String(tripId));
      if (tripIndex == null) return [];
      const times = [];
      for (let offset = index.tripOffsets[tripIndex]; offset < index.tripOffsets[tripIndex + 1]; offset++) {
        const rowIndex = index.tripRows[offset], base = index.rowOffset + rowIndex * 16, view = index.view;
        const stopIndex = view.getUint16(base + 2, true), arrival = view.getUint32(base + 4, true);
        const departure = view.getUint32(base + 8, true), sequence = view.getUint16(base + 12, true);
        const headsignIndex = view.getUint16(base + 14, true);
        times.push({stop_id: gtfs.stops[stopIndex].id, arrival_time: formatGtfsTime(arrival),
          departure_time: formatGtfsTime(departure), arrival_time_seconds: arrival, departure_time_seconds: departure,
          stop_sequence: sequence, stop_headsign: index.headsigns[headsignIndex] || ''});
      }
      return times.sort((a, b) => a.stop_sequence - b.stop_sequence);
    }).catch(error => { state.tripTimesCache.delete(tripId); throw error; });
    state.tripTimesCache.set(tripId, pending);
    return pending;
  }
  function tripInfo(tripId) {
    if (state.tripInfoCache.has(tripId)) return state.tripInfoCache.get(tripId);
    const pending = loadStaticGtfs().then(gtfs => gtfs.tripsById.get(String(tripId)) || {});
    state.tripInfoCache.set(tripId, pending);
    return pending;
  }
  function loadBundledShape(shapeId) {
    if (window.AT_BETA_ROUTE_SHAPES && Array.isArray(window.AT_BETA_ROUTE_SHAPES[shapeId])) return Promise.resolve(window.AT_BETA_ROUTE_SHAPES[shapeId]);
    if (!state.bundledShapesPromise) {
      state.bundledShapesPromise = new Promise(resolve => {
        const script = document.createElement('script');
        script.src = 'js/beta-route-shapes.js';
        script.onload = () => resolve(window.AT_BETA_ROUTE_SHAPES || {});
        script.onerror = () => resolve({});
        document.head.append(script);
      });
    }
    return state.bundledShapesPromise.then(shapes => Array.isArray(shapes[shapeId]) ? shapes[shapeId] : []);
  }
  async function loadStaticShapesText() {
    if (state.staticShapesText) return state.staticShapesText;
    if (!state.staticShapesPromise) {
      state.staticShapesPromise = loadStaticGtfs().then(async gtfs => {
        const buffer = await decompressStaticGzip(gtfs.manifest.shapesFile);
        state.staticShapesText = new TextDecoder().decode(buffer);
        return state.staticShapesText;
      }).catch(error => {
        state.staticShapesPromise = null;
        throw error;
      });
    }
    return state.staticShapesPromise;
  }
  function loadGtfsShape(shapeId) {
    if (!shapeId) return Promise.resolve([]);
    if (window.AT_BETA_ROUTE_SHAPES && Array.isArray(window.AT_BETA_ROUTE_SHAPES[shapeId])) return Promise.resolve(window.AT_BETA_ROUTE_SHAPES[shapeId]);
    if (state.tripShapeCache.has(shapeId)) return state.tripShapeCache.get(shapeId);
    const pending = loadStaticShapesText().then(source => {
      const prefix = String(shapeId) + ',', points = [];
      let start = 0, firstRow = true;
      while (start < source.length) {
        let end = source.indexOf('\n', start);
        if (end < 0) end = source.length;
        const line = source.slice(start, end).replace(/\r$/, '');
        if (!firstRow && line.startsWith(prefix)) {
          const columns = line.split(',');
          const lat = Number(columns[1]), lng = Number(columns[2]), sequence = Number(columns[3]);
          if (Number.isFinite(lat) && Number.isFinite(lng) && Number.isFinite(sequence)) points.push({lat, lng, sequence});
        }
        firstRow = false;
        start = end + 1;
      }
      points.sort((a, b) => a.sequence - b.sequence);
      return points.map(point => [point.lat, point.lng]);
    }).catch(() => loadBundledShape(shapeId));
    state.tripShapeCache.set(shapeId, pending);
    return pending;
  }
  function decodePolyline6(encoded) {
    let index = 0, latitude = 0, longitude = 0;
    const points = [];
    const readDelta = () => {
      let result = 0, shift = 0, byte;
      do {
        byte = encoded.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20 && index < encoded.length);
      return result & 1 ? ~(result >> 1) : result >> 1;
    };
    while (index < encoded.length) {
      latitude += readDelta();
      longitude += readDelta();
      points.push([latitude / 1000000, longitude / 1000000]);
    }
    return points;
  }
  function routingGeometryKey(leg) {
    const from = leg.from, to = leg.to;
    if (!validPoint(from) || !validPoint(to)) return '';
    const pointKey = point => Number(point.lat).toFixed(5) + ',' + Number(point.lng).toFixed(5);
    return [leg.mode, pointKey(from), pointKey(to), $('#step-free').checked ? 'step-free' : 'standard',
      $('#avoid-hills').checked ? 'avoid-hills' : 'hills-ok', $('#protected-cycling').checked ? 'calmer-cycle' : 'any-cycle',
      leg.mode === 'cycle' ? cyclingSpeed() : walkingSpeed()].join(':');
  }
  function loadOsmRoute(leg) {
    const key = routingGeometryKey(leg);
    if (!key) return Promise.resolve({points: [], source: 'unavailable'});
    if (state.routedGeometryCache.has(key)) return state.routedGeometryCache.get(key);
    const costing = leg.mode === 'cycle' ? 'bicycle' : 'pedestrian';
    const request = {
      locations: [leg.from, leg.to].map(point => ({lat: Number(point.lat), lon: Number(point.lng), type: 'break'})),
      costing,
      units: 'kilometers',
      directions_options: {units: 'kilometers'}
    };
    if (costing === 'bicycle') {
      request.costing_options = {bicycle: {
        bicycle_type: 'hybrid',
        cycling_speed: cyclingSpeed(),
        use_roads: $('#protected-cycling').checked ? 0.05 : 0.45,
        use_hills: $('#avoid-hills').checked ? 0.05 : 0.5,
        use_ferry: 0,
        exclude_ferries: true
      }};
    } else {
      request.costing_options = {pedestrian: {
        walking_speed: walkingSpeed(),
        use_hills: $('#avoid-hills').checked ? 0.05 : 0.5,
        ferry_cost: 43200,
        step_penalty: $('#step-free').checked ? 10000 : 0,
        use_ferry: 0,
        exclude_ferries: true
      }};
    }
    const url = new URL('https://valhalla1.openstreetmap.de/route');
    url.searchParams.set('json', JSON.stringify(request));
    const pending = fetch(url, {
      headers: {Accept: 'application/json', 'X-Client-Id': 'departure-board-journey-planner-prototype'}
    }).then(response => {
      if (!response.ok) throw new Error('OpenStreetMap routing returned ' + response.status);
      return response.json();
    }).then(json => {
      const legData = json.trip && json.trip.legs && json.trip.legs[0];
      const maneuverUsesFerry = maneuver => maneuver && (
        maneuver.ferry === true || maneuver.rail_ferry === true ||
        [28, 29].includes(Number(maneuver.type)) ||
        /\b(?:board|take|enter|exit)(?:\s+the)?\s+(?:car\s+)?ferry\b|\bferry crossing\b/i
          .test(String(maneuver.instruction || ''))
      );
      const usesFerry = (legData && Array.isArray(legData.maneuvers) ? legData.maneuvers : [])
        .some(maneuverUsesFerry) ||
        Boolean(json.trip && json.trip.summary && json.trip.summary.has_ferry) ||
        Boolean(legData && legData.summary && legData.summary.has_ferry);
      if (usesFerry) return {points: [], source: 'ferry-excluded'};
      const points = legData && legData.shape ? decodePolyline6(legData.shape) : [];
      if (points.length < 2) throw new Error('No routable path was returned.');
      return {points, source: 'openstreetmap', distanceKm: Number(legData.summary && legData.summary.length)};
    }).catch(() => ({points: [], source: 'unavailable'}));
    state.routedGeometryCache.set(key, pending);
    return pending;
  }
  function nearestPointIndex(points, point) {
    let nearestIndex = -1, nearestDistance = Infinity;
    points.forEach((candidate, index) => {
      if (!Array.isArray(candidate) || candidate.length < 2) return;
      const distance = (Number(candidate[0]) - Number(point.lat)) ** 2 + (Number(candidate[1]) - Number(point.lng)) ** 2;
      if (distance < nearestDistance) { nearestDistance = distance; nearestIndex = index; }
    });
    return nearestIndex;
  }
  function shapeBetweenStops(points, from, to) {
    if (points.length < 2) return [];
    const start = nearestPointIndex(points, from), end = nearestPointIndex(points, to);
    if (start < 0 || end < 0 || start === end) return [];
    return start < end ? points.slice(start, end + 1) : points.slice(end, start + 1).reverse();
  }
  function loadLegMapGeometry(leg) {
    if (['bus', 'train', 'ferry'].includes(leg.mode)) {
      if (leg.shapeId) {
        return loadGtfsShape(leg.shapeId).then(points => {
          const section = shapeBetweenStops(points, leg.from, leg.to);
          return section.length > 1
            ? {points: section, source: 'gtfs-shape'}
            : {points: (leg.stopPath || []).map(stop => [Number(stop.lat), Number(stop.lng)]), source: 'gtfs-stops'};
        });
      }
      return Promise.resolve({points: (leg.stopPath || []).map(stop => [Number(stop.lat), Number(stop.lng)]), source: 'gtfs-stops'});
    }
    if (leg.mode === 'walk' || leg.mode === 'cycle') return loadOsmRoute(leg);
    return Promise.resolve({points: [], source: 'unavailable'});
  }

  function validPoint(point) { return point && Number.isFinite(Number(point.lat)) && Number.isFinite(Number(point.lng)); }
  function distanceKm(a, b) {
    if (!validPoint(a) || !validPoint(b)) return Infinity;
    const rad = value => Number(value) * Math.PI / 180;
    const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }
  function estimatedWalkKm(a, b) { return distanceKm(a, b) * 1.25; }
  function walkingSpeed() {
    return $('#walk-pace').value === 'slow' ? 3.6 : $('#walk-pace').value === 'fast' ? 5.8 : 4.8;
  }
  function cyclingSpeed() {
    const selected = $('#cycle-pace').value;
    return selected === 'easy' ? 12 : selected === 'brisk' ? 20 : 15;
  }
  function minutesForWalk(km) { return Math.max(0, Math.ceil(km / walkingSpeed() * 60)); }
  function accessDurationMinutes(km, mode) {
    return mode === 'cycle'
      ? Math.max(0, Math.ceil(Number(km || 0) / (profile() === 'ebike' ? 18 : 15) * 60))
      : minutesForWalk(Number(km || 0));
  }
  function serviceSeconds(value, explicitSeconds) {
    if (explicitSeconds !== null && explicitSeconds !== undefined && explicitSeconds !== '') {
      const direct = Number(explicitSeconds);
      if (Number.isFinite(direct)) return direct;
    }
    const match = String(value || '').match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] || 0) : NaN;
  }
  function timeOnServiceDate(date, seconds) {
    const midnight = new Date(date + 'T00:00:00');
    return new Date(midnight.getTime() + Number(seconds) * 1000).getTime();
  }
  function serviceWindows(date, hour, mode) {
    const windows = [];
    if (mode === 'depart') {
      const start = Math.max(0, hour);
      windows.push({date, start, range: Math.max(1, Math.min(8, 30 - start))});
      if (hour < 3) {
        const previous = new Date(date + 'T00:00:00');
        previous.setDate(previous.getDate() - 1);
        const start = 24 + hour;
        windows.push({date: nzDate(previous), start, range: Math.max(1, Math.min(6, 30 - start))});
      }
    } else {
      const start = Math.max(0, hour - 8);
      windows.push({date, start, range: Math.max(1, Math.min(10, 30 - start))});
      if (hour < 8) {
        const previous = new Date(date + 'T00:00:00');
        previous.setDate(previous.getDate() - 1);
        const previousStart = Math.max(18, 24 + hour - 8);
        windows.push({date: nzDate(previous), start: previousStart, range: Math.max(1, Math.min(8, 30 - previousStart))});
      }
    }
    return windows;
  }
  function stopCandidates(place, catalog, maxWalkKm, stepFree, allowCycleAccess, candidateLimit = 16) {
    if (!validPoint(place)) return [];
    const byId = place.id ? catalog.find(stop => stop.id === place.id) : null;
    const stationPlatforms = byId && byId.locationType === 1
      ? catalog.filter(stop => stop.parent === byId.id && stop.locationType === 0)
      : byId && byId.locationType === 0 ? [byId] : [];
    const nearbyStops = catalog.filter(stop => stop.locationType === 0);
    const possible = [...new Map(stationPlatforms.concat(nearbyStops).map(stop => [stop.id, stop])).values()];
    const candidates = possible.map(stop => {
      const distance = estimatedWalkKm(place, stop);
      const accessMode = allowCycleAccess ? (distance <= 8 ? 'cycle' : '') : (distance <= maxWalkKm ? 'walk' : '');
      return Object.assign({}, stop, {accessMode, walkKm: accessMode === 'walk' ? distance : 0, cycleKm: accessMode === 'cycle' ? distance : 0});
    }).filter(stop => stop.accessMode && (!stepFree || stop.wheelchairBoarding === 1))
      .sort((a, b) => (a.walkKm + a.cycleKm) - (b.walkKm + b.cycleKm));
    const limit = Math.max(1, candidateLimit);
    if (!allowCycleAccess || candidates.length <= limit) return candidates.slice(0, limit);

    // Cycling makes a larger radius useful, but dense areas can have dozens of
    // local stops before a useful station or bus interchange appears. Keep most
    // of the nearby stops, then reserve room for major hubs and distance bands.
    const parents = new Map(catalog.filter(stop => stop.locationType > 0).map(stop => [stop.id, stop]));
    const isHub = stop => /station|terminal|interchange|transport cent(?:re|er)|park and ride/i
      .test([stop.name, parents.get(stop.parent)?.name || ''].join(' '));
    const selected = candidates.slice(0, Math.max(1, Math.floor(limit * .55)));
    const selectedIds = new Set(selected.map(stop => stop.id));
    const add = stop => {
      if (selected.length >= limit || selectedIds.has(stop.id)) return;
      selected.push(stop);
      selectedIds.add(stop.id);
    };
    candidates.filter(isHub).slice(0, Math.max(1, Math.floor(limit * .3))).forEach(add);

    const maxDistance = Math.max(...candidates.map(stop => stop.cycleKm));
    const bands = Math.min(8, Math.max(1, limit - selected.length));
    for (let band = 1; band <= bands && selected.length < limit; band++) {
      const targetDistance = maxDistance * band / (bands + 1);
      const stop = candidates.filter(item => !selectedIds.has(item.id))
        .sort((a, b) => Math.abs(a.cycleKm - targetDistance) - Math.abs(b.cycleKm - targetDistance))[0];
      if (stop) add(stop);
    }
    candidates.forEach(add);
    return selected;
  }
  function transferBoardingCandidates(transferStop, catalog, maxWalkKm, transitModes, candidateLimit = 24) {
    const candidates = catalog.filter(stop => stop.locationType === 0).map(stop => ({
      stop, walkKm: estimatedWalkKm(transferStop, stop)
    })).filter(item => Number.isFinite(item.walkKm) && item.walkKm <= maxWalkKm)
      .sort((a, b) => a.walkKm - b.walkKm);
    if (candidates.length <= candidateLimit) return candidates;

    const selected = new Map();
    const add = item => {
      if (selected.size < candidateLimit && !selected.has(item.stop.id)) selected.set(item.stop.id, item);
    };
    candidates.slice(0, Math.min(8, candidateLimit)).forEach(add);
    const parents = new Map(catalog.filter(stop => stop.locationType > 0).map(stop => [stop.id, stop]));
    const isNamedHub = item => [0, 3, -1].includes(Number(item.stop.vehicleType)) &&
      /lower albert|hibiscus coast|albany bus station|constellation|westgate|new lynn/i.test(item.stop.name);
    const isCityHub = item => [0, 3, -1].includes(Number(item.stop.vehicleType)) && /britomart/i.test(item.stop.name);
    const isMajorBoardingPoint = item => [0, 3, -1].includes(Number(item.stop.vehicleType)) &&
      /station|terminal|interchange|transport cent(?:re|er)|park and ride/i
        .test([item.stop.name, parents.get(item.stop.parent)?.name || ''].join(' '));
    // Keep nearby interchanges such as Lower Albert and Hibiscus Coast in the
    // sample. A broad uniform sample can skip the only stop serving the next
    // route even when that stop is only a few hundred metres away.
    candidates.filter(isNamedHub).forEach(add);
    candidates.filter(isCityHub).forEach(add);
    candidates.filter(isMajorBoardingPoint).forEach(add);

    // Dense interchanges can have many platforms and ferry piers closer than
    // the bus stop needed for the next leg. Reserve part of the candidate
    // budget for each selected transit mode, sampled across the whole walking
    // radius, before filling any remaining slots with the nearest stops.
    const vehicleTypes = {bus: new Set([0, 3, -1]), train: new Set([2]), ferry: new Set([4])};
    const modeBuckets = [...transitModes].map(mode => ({
      mode,
      items: candidates.filter(item => vehicleTypes[mode] && vehicleTypes[mode].has(Number(item.stop.vehicleType)))
    })).filter(bucket => bucket.items.length);
    // Bus routes span many more stops than trains or ferries, so give them a
    // wider sample while still reserving candidates for the other modes.
    const budgets = new Map(modeBuckets.map(bucket => [
      bucket.mode, Math.min(bucket.mode === 'bus' ? 16 : 2, bucket.items.length)
    ]));
    let spare = Math.max(0, candidateLimit - selected.size - [...budgets.values()].reduce((sum, count) => sum + count, 0));
    while (spare > 0) {
      const bucket = modeBuckets.filter(item => (budgets.get(item.mode) || 0) < item.items.length)
        .sort((a, b) => b.items.length / ((budgets.get(b.mode) || 0) + 1) - a.items.length / ((budgets.get(a.mode) || 0) + 1))[0];
      if (!bucket) break;
      budgets.set(bucket.mode, budgets.get(bucket.mode) + 1);
      spare--;
    }
    modeBuckets.forEach(bucket => {
      const count = budgets.get(bucket.mode);
      for (let index = 0; index < count; index++) {
        const position = count >= bucket.items.length
          ? index
          : Math.floor((index + 1) * bucket.items.length / (count + 1));
        add(bucket.items[position]);
      }
    });
    candidates.forEach(add);
    return [...selected.values()];
  }
  async function stopTrips(stop, window) {
    const [gtfs, index] = await Promise.all([loadStaticGtfs(), loadScheduleIndex()]);
    const stopIndex = gtfs.stopIndexById.get(String(stop.id));
    if (stopIndex == null) return [];
    const active = activeTripsForDate(window.date, gtfs);
    const startSeconds = Math.max(0, Number(window.start) || 0) * 3600;
    const endSeconds = (Math.max(0, Number(window.start) || 0) + Math.max(1, Number(window.range) || 1)) * 3600;
    const departures = [];
    for (let offset = index.stopOffsets[stopIndex]; offset < index.stopOffsets[stopIndex + 1]; offset++) {
      const rowIndex = index.stopRows[offset], base = index.rowOffset + rowIndex * 16, view = index.view;
      const tripIndex = view.getUint16(base, true), departure = view.getUint32(base + 8, true);
      if (!active[tripIndex] || departure < startSeconds || departure >= endSeconds) continue;
      const trip = gtfs.trips[tripIndex];
      const sequence = view.getUint16(base + 12, true), headsignIndex = view.getUint16(base + 14, true);
      departures.push({trip_id: trip.trip_id, route_id: trip.route_id, trip_headsign: trip.trip_headsign || '',
        stop_headsign: index.headsigns[headsignIndex] || '', stop_id: stop.id, stop_sequence: sequence,
        departure_time: formatGtfsTime(departure), departure_time_seconds: departure,
        serviceDate: window.date, boardStop: stop});
    }
    return departures;
  }
  function routeMode(route) {
    const type = Number(route && route.route_type);
    return type === 3 ? 'bus' : type === 2 ? 'train' : type === 4 ? 'ferry' : '';
  }
  function gtfsRouteColor(value) {
    const hex = String(value || '').trim().replace(/^#/, '');
    return /^[0-9a-f]{6}$/i.test(hex) ? '#' + hex.toUpperCase() : '';
  }
  function routeColors(route) {
    const background = gtfsRouteColor(route && route.route_color);
    if (!background) return {background: '', text: ''};
    const declaredText = gtfsRouteColor(route && route.route_text_color);
    if (declaredText) return {background, text: declaredText};
    const hex = background.slice(1);
    const red = parseInt(hex.slice(0, 2), 16);
    const green = parseInt(hex.slice(2, 4), 16);
    const blue = parseInt(hex.slice(4, 6), 16);
    const brightness = (red * 299 + green * 587 + blue * 114) / 1000;
    return {background, text: brightness >= 150 ? '#173246' : '#FFFFFF'};
  }
  function modeLabel(mode) { return mode === 'bus' ? 'Bus' : mode === 'train' ? 'Train' : mode === 'ferry' ? 'Ferry' : mode === 'cycle' ? 'Cycle' : 'Walk'; }
  function selectedTransitModes() {
    return new Set($$('[data-mode]').filter(input => input.checked).map(input => input.dataset.mode).filter(mode => ['bus', 'train', 'ferry'].includes(mode)));
  }
  function connectionBuffer() { return $('#reliable-connections').checked ? 8 : 5; }
  function getStopById(catalog, id) { return catalog.find(stop => stop.id === id) || null; }
  function tripStopIndex(times, stopId, sequence) {
    const exact = times.findIndex(stop => stop.stop_id === stopId && (sequence == null || Number(stop.stop_sequence) === Number(sequence)));
    return exact >= 0 ? exact : times.findIndex(stop => stop.stop_id === stopId);
  }
  function scheduledTime(date, record, key) {
    return timeOnServiceDate(date, serviceSeconds(record[key], record[key + '_seconds']));
  }
  function tripVehicleStatus(info, mode) {
    if (profile() === 'none' || !['bike', 'ebike', 'folding', 'scooter'].includes(profile())) return 'compatible';
    const allowed = Number(info && info.bikes_allowed);
    if (profile() === 'bike' || profile() === 'ebike') return allowed === 1 ? 'compatible' : allowed === 2 ? 'unavailable' : 'uncertain';
    if (profile() === 'folding' && allowed === 1) return 'compatible';
    return 'uncertain';
  }
  function recordAccessible(info, board, alight) {
    return Number(info && info.wheelchair_accessible) === 1 &&
      Number(board && board.wheelchairBoarding) === 1 &&
      Number(alight && alight.wheelchairBoarding) === 1;
  }
  function buildWalkRoute(origin, destination, mode, requestedAt) {
    const straight = distanceKm(origin, destination);
    const km = estimatedWalkKm(origin, destination);
    const cycle = mode === 'cycle';
    const speed = cycle ? cyclingSpeed() : walkingSpeed();
    const duration = Math.max(1, Math.ceil(km / speed * 60));
    if (!Number.isFinite(km)) return null;
    const departureAt = state.timeMode === 'arrive' ? requestedAt - duration * 60000 : requestedAt;
    const arrivalAt = departureAt + duration * 60000;
    return {
      id: mode + ':direct',
      source: cycle ? 'cycling' : 'walking',
      title: cycle ? 'Cycle directly' : 'Walk directly',
      subtitle: 'Approx. ' + km.toFixed(1) + ' km by ' + (cycle ? 'cycle' : 'foot'),
      duration, departureAt, arrivalAt, transferCount: 0, walkKm: cycle ? 0 : km,
      cycleKm: cycle ? km : 0, requirements: [mode], accessible: false, vehicleStatus: 'compatible',
      connectionWait: 0, tags: [[cycle ? 'cycle' : 'walk', cycle ? 'Cycle estimate' : 'Walk estimate']],
      legs: [{mode, title: cycle ? 'Cycle to your destination' : 'Walk to your destination',
        detail: 'Time and distance are estimates; the map follows mapped roads and paths where available.',
        startAt: departureAt, endAt: arrivalAt, distanceKm: km, from: origin, to: destination}],
      geometry: [origin, destination], straightKm: straight
    };
  }
  function makeTransitRoute(first, second, firstTimes, secondTimes, alightStop, catalog, routeCatalog, requestedAt, mode, firstInfo, secondInfo) {
    const firstMode = routeMode(routeCatalog.get(first.route_id));
    const secondMode = second ? routeMode(routeCatalog.get(second.route_id)) : '';
    if (!firstMode || second && !secondMode) return null;
    const firstBoard = first.boardStop;
    const firstIndex = tripStopIndex(firstTimes, first.stop_id || firstBoard.id, first.stop_sequence);
    if (firstIndex < 0) return null;
    const firstBoardTime = scheduledTime(first.serviceDate, firstTimes[firstIndex], 'departure_time');
    const firstAlight = second ? getStopById(catalog, second.transferStop.id) : alightStop;
    if (!firstAlight) return null;
    const firstAlightIndex = second
      ? tripStopIndex(firstTimes, firstAlight.id, second.transferSequence)
      : firstTimes.findIndex((stop, index) => index > firstIndex && stop.stop_id === firstAlight.id);
    if (firstAlightIndex <= firstIndex) return null;
    const firstAlightTime = scheduledTime(first.serviceDate, firstTimes[firstAlightIndex], 'arrival_time');
    const originAccessKm = Number(firstBoard.walkKm || 0) + Number(firstBoard.cycleKm || 0);
    const originAccessMode = firstBoard.accessMode || 'walk';
    const originAccessMinutes = accessDurationMinutes(originAccessKm, originAccessMode);
    let transferWalkKm = 0;
    let secondBoardTime = 0;
    let secondAlightTime = 0;
    let secondBoard = null;
    let secondAlightIndex = -1;
    let secondAlightRecord = null;
    if (second) {
      secondBoard = second.boardStop;
      transferWalkKm = estimatedWalkKm(firstAlight, secondBoard);
      const transferWalkMin = minutesForWalk(transferWalkKm);
      const transferWait = (scheduledTime(second.serviceDate, second, 'departure_time') - firstAlightTime) / 60000 - transferWalkMin;
      if (transferWait < 0) return null;
      const secondIndex = tripStopIndex(secondTimes, second.stop_id || secondBoard.id, second.stop_sequence);
      if (secondIndex < 0) return null;
      secondBoardTime = scheduledTime(second.serviceDate, secondTimes[secondIndex], 'departure_time');
      secondAlightIndex = secondTimes.findIndex((stop, index) => index > secondIndex && stop.stop_id === alightStop.id);
      if (secondAlightIndex <= secondIndex) return null;
      secondAlightRecord = secondTimes[secondAlightIndex];
      secondAlightTime = scheduledTime(second.serviceDate, secondAlightRecord, 'arrival_time');
    }
    const finalArrival = second ? secondAlightTime : firstAlightTime;
    const destinationAccessKm = Number(alightStop.walkKm || 0) + Number(alightStop.cycleKm || 0);
    const destinationAccessMode = alightStop.accessMode || 'walk';
    const destinationAccessMinutes = accessDurationMinutes(destinationAccessKm, destinationAccessMode);
    const destinationArrival = finalArrival + destinationAccessMinutes * 60000;
    const departureAt = state.timeMode === 'depart' ? requestedAt : firstBoardTime - originAccessMinutes * 60000;
    if (state.timeMode === 'depart' && firstBoardTime < requestedAt + originAccessMinutes * 60000) return null;
    if (state.timeMode === 'arrive' && destinationArrival > requestedAt) return null;
    const firstRoute = routeCatalog.get(first.route_id) || {};
    const secondRoute = second ? routeCatalog.get(second.route_id) || {} : null;
    const firstColors = routeColors(firstRoute);
    const secondColors = second ? routeColors(secondRoute) : {background: '', text: ''};
    const firstRouteName = firstRoute.route_short_name || first.route_id;
    const secondRouteName = second ? secondRoute.route_short_name || second.route_id : '';
    const originWalkKm = originAccessMode === 'walk' ? originAccessKm : 0;
    const destinationWalkKm = destinationAccessMode === 'walk' ? destinationAccessKm : 0;
    const cycleKm = (originAccessMode === 'cycle' ? originAccessKm : 0) +
      (destinationAccessMode === 'cycle' ? destinationAccessKm : 0);
    const walkKm = originWalkKm + transferWalkKm + destinationWalkKm;
    const vehicleStatuses = [tripVehicleStatus(firstInfo, firstMode)];
    if (second) vehicleStatuses.push(tripVehicleStatus(secondInfo, secondMode));
    const vehicleStatus = vehicleStatuses.includes('unavailable') ? 'unavailable' : vehicleStatuses.includes('uncertain') ? 'uncertain' : 'compatible';
    if ((profile() === 'bike' || profile() === 'ebike') && vehicleStatus === 'unavailable') return null;
    if ((profile() === 'folding' || profile() === 'scooter') && vehicleStatus === 'unavailable') return null;
    const accessible = recordAccessible(firstInfo, firstBoard, firstAlight) &&
      (!second || recordAccessible(secondInfo, secondBoard, alightStop));
    const legs = [];
    let cursor = departureAt;
    if (originAccessMinutes > 0) {
      legs.push({mode: originAccessMode, title: (originAccessMode === 'cycle' ? 'Cycle to ' : 'Walk to ') + firstBoard.name,
        detail: Math.round(originAccessKm * 1000) + ' m estimated; mapped routes appear on the map when available.',
        startAt: cursor, endAt: cursor + originAccessMinutes * 60000, distanceKm: originAccessKm,
        from: state.places.origin, to: firstBoard});
      cursor += originAccessMinutes * 60000;
    }
    if (firstBoardTime > cursor + 2 * 60000) {
      legs.push({mode: 'wait', title: 'Wait at ' + firstBoard.name, detail: 'Scheduled departure ' + clockAt(new Date(firstBoardTime)) + '.',
        startAt: cursor, endAt: firstBoardTime});
      cursor = firstBoardTime;
    }
    legs.push({mode: firstMode, title: 'Take ' + modeLabel(firstMode) + ' ' + firstRouteName + ' toward ' + (first.stop_headsign || first.trip_headsign || 'your destination'),
      detail: 'Board ' + firstBoard.name + '; alight at ' + firstAlight.name + ' after ' + (firstAlightIndex - firstIndex) + ' stops.',
      startAt: firstBoardTime, endAt: firstAlightTime, from: firstBoard, to: firstAlight,
      routeCode: firstRouteName, headsign: first.stop_headsign || first.trip_headsign || '',
      routeColor: firstColors.background,
      stopCount: firstAlightIndex - firstIndex, shapeId: first.shape_id || firstInfo.shape_id || '',
      tripId: first.trip_id,
      stopPath: firstTimes.slice(firstIndex, firstAlightIndex + 1).map(time => getStopById(catalog, time.stop_id)).filter(Boolean)});
    if (second) {
      const transferWalkMin = minutesForWalk(transferWalkKm);
      if (transferWalkMin > 0) {
        legs.push({mode: 'walk', title: 'Walk to your next service', detail: Math.round(transferWalkKm * 1000) + ' m estimated transfer walk.',
          startAt: firstAlightTime, endAt: firstAlightTime + transferWalkMin * 60000, distanceKm: transferWalkKm,
          from: firstAlight, to: secondBoard});
      }
      if (secondBoardTime > firstAlightTime + (transferWalkMin + 2) * 60000) {
        legs.push({mode: 'wait', title: 'Wait for ' + modeLabel(secondMode) + ' ' + secondRouteName,
          detail: 'Scheduled departure ' + clockAt(new Date(secondBoardTime)) + '.',
          startAt: firstAlightTime + transferWalkMin * 60000, endAt: secondBoardTime});
      }
      const secondIndex = tripStopIndex(secondTimes, second.stop_id || secondBoard.id, second.stop_sequence);
      legs.push({mode: secondMode, title: 'Take ' + modeLabel(secondMode) + ' ' + secondRouteName + ' toward ' + (second.stop_headsign || second.trip_headsign || 'your destination'),
        detail: 'Board ' + secondBoard.name + '; alight at ' + alightStop.name + ' after ' + (secondAlightIndex - secondIndex) + ' stops.',
        startAt: secondBoardTime, endAt: secondAlightTime, from: secondBoard, to: alightStop,
        routeCode: secondRouteName, headsign: second.stop_headsign || second.trip_headsign || '',
        routeColor: secondColors.background,
        stopCount: secondAlightIndex - secondIndex, shapeId: second.shape_id || secondInfo.shape_id || '',
        tripId: second.trip_id,
        stopPath: secondTimes.slice(secondIndex, secondAlightIndex + 1).map(time => getStopById(catalog, time.stop_id)).filter(Boolean)});
    }
    if (destinationAccessMinutes > 0) {
      legs.push({mode: destinationAccessMode, title: (destinationAccessMode === 'cycle' ? 'Cycle to ' : 'Walk to ') + state.places.destination.name,
        detail: Math.round(destinationAccessKm * 1000) + ' m estimated; mapped routes appear on the map when available.',
        startAt: finalArrival, endAt: destinationArrival, distanceKm: destinationAccessKm,
        from: alightStop, to: state.places.destination});
    }
    const transitModes = second ? [firstMode, secondMode] : [firstMode];
    const requirements = [...new Set(transitModes.concat(cycleKm > .03 ? ['cycle'] : []))];
    const tags = [];
    if (originAccessKm > .04) tags.push([originAccessMode, originAccessMode === 'cycle' ? 'Cycle' : 'Walk']);
    tags.push(['transit', modeLabel(firstMode) + ' ' + firstRouteName, firstColors.background, firstColors.text]);
    if (second) {
      if (transferWalkKm > .04) tags.push(['walk', 'Transfer']);
      tags.push(['transit', modeLabel(secondMode) + ' ' + secondRouteName, secondColors.background, secondColors.text]);
    }
    if (destinationAccessKm > .04) tags.push([destinationAccessMode, destinationAccessMode === 'cycle' ? 'Cycle' : 'Walk']);
    const tripIds = [first.trip_id, second && second.trip_id].filter(Boolean);
    return {
      id: 'service:' + tripIds.join(':'),
      source: 'transit',
      title: transitModes.map(modeLabel).join(' + ') + ' journey',
      subtitle: firstBoard.name + ' to ' + alightStop.name,
      duration: Math.max(1, Math.ceil((destinationArrival - departureAt) / 60000)),
      departureAt, arrivalAt: destinationArrival, transferCount: second ? 1 : 0,
      walkKm, cycleKm, requirements, accessible, vehicleStatus,
      connectionWait: second ? Math.max(0, Math.round((secondBoardTime - firstAlightTime) / 60000 - minutesForWalk(transferWalkKm))) : 0,
      connectionBuffer: connectionBuffer(),
      tags, legs, firstServiceDate: first.serviceDate,
      geometry: [state.places.origin, firstBoard, firstAlight, secondBoard, alightStop, state.places.destination].filter(Boolean),
      routeIds: transitModes.map((_, index) => index ? second.route_id : first.route_id), tripIds,
      shapeIds: legs.filter(leg => leg.shapeId).map(leg => leg.shapeId)
    };
  }
  function makeMultiTransitRoute(segments, alightStop, catalog, routeCatalog, requestedAt, mode) {
    if (!Array.isArray(segments) || segments.length < 3) return null;
    const entries = [];
    let transferWalkKm = 0;
    let tightestConnection = Infinity;
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      const ref = segment.ref;
      const route = routeCatalog.get(ref.route_id);
      const serviceMode = routeMode(route);
      if (!serviceMode) return null;
      const boardStop = ref.boardStop || getStopById(catalog, ref.stop_id);
      const boardIndex = tripStopIndex(segment.times, ref.stop_id || boardStop && boardStop.id, ref.stop_sequence);
      const toStop = index + 1 < segments.length
        ? getStopById(catalog, segments[index + 1].ref.transferStop && segments[index + 1].ref.transferStop.id)
        : alightStop;
      if (!boardStop || !toStop || boardIndex < 0) return null;
      const alightIndex = index + 1 < segments.length
        ? tripStopIndex(segment.times, toStop.id, segments[index + 1].ref.transferSequence)
        : segment.times.findIndex((time, timeIndex) => timeIndex > boardIndex && time.stop_id === toStop.id);
      if (alightIndex <= boardIndex) return null;
      const boardTime = scheduledTime(ref.serviceDate, segment.times[boardIndex], 'departure_time');
      const alightTime = scheduledTime(ref.serviceDate, segment.times[alightIndex], 'arrival_time');
      if (!Number.isFinite(boardTime) || !Number.isFinite(alightTime) || alightTime < boardTime) return null;
      const transferWalk = index + 1 < segments.length
        ? estimatedWalkKm(toStop, segments[index + 1].ref.boardStop)
        : 0;
      if (index + 1 < segments.length) {
        const next = segments[index + 1].ref;
        const nextBoardTime = scheduledTime(next.serviceDate, next, 'departure_time');
        const walkMinutes = minutesForWalk(transferWalk);
        const connectionWait = (nextBoardTime - alightTime) / 60000 - walkMinutes;
        if (!Number.isFinite(connectionWait) || connectionWait < 0) return null;
        tightestConnection = Math.min(tightestConnection, connectionWait);
        transferWalkKm += transferWalk;
      }
      entries.push({segment, ref, route, serviceMode, boardStop, boardIndex, toStop, alightIndex,
        boardTime, alightTime, transferWalk});
    }
    const first = entries[0];
    const last = entries[entries.length - 1];
    const originAccessKm = Number(first.boardStop.walkKm || 0) + Number(first.boardStop.cycleKm || 0);
    const originAccessMode = first.boardStop.accessMode || 'walk';
    const originAccessMinutes = accessDurationMinutes(originAccessKm, originAccessMode);
    const destinationAccessKm = Number(alightStop.walkKm || 0) + Number(alightStop.cycleKm || 0);
    const destinationAccessMode = alightStop.accessMode || 'walk';
    const destinationAccessMinutes = accessDurationMinutes(destinationAccessKm, destinationAccessMode);
    const departureAt = mode === 'depart' ? requestedAt : first.boardTime - originAccessMinutes * 60000;
    const destinationArrival = last.alightTime + destinationAccessMinutes * 60000;
    if (mode === 'depart' && first.boardTime < requestedAt + originAccessMinutes * 60000) return null;
    if (mode === 'arrive' && destinationArrival > requestedAt) return null;

    const vehicleStatuses = entries.map(entry => tripVehicleStatus(entry.segment.info, entry.serviceMode));
    const vehicleStatus = vehicleStatuses.includes('unavailable') ? 'unavailable'
      : vehicleStatuses.includes('uncertain') ? 'uncertain' : 'compatible';
    if ((profile() === 'bike' || profile() === 'ebike' || profile() === 'folding' || profile() === 'scooter') && vehicleStatus === 'unavailable') return null;
    const accessible = entries.every(entry => recordAccessible(entry.segment.info, entry.boardStop, entry.toStop));
    const originWalkKm = originAccessMode === 'walk' ? originAccessKm : 0;
    const destinationWalkKm = destinationAccessMode === 'walk' ? destinationAccessKm : 0;
    const cycleKm = (originAccessMode === 'cycle' ? originAccessKm : 0) +
      (destinationAccessMode === 'cycle' ? destinationAccessKm : 0);
    const walkKm = originWalkKm + transferWalkKm + destinationWalkKm;
    const legs = [];
    let cursor = departureAt;
    if (originAccessMinutes > 0) {
      legs.push({mode: originAccessMode, title: (originAccessMode === 'cycle' ? 'Cycle to ' : 'Walk to ') + first.boardStop.name,
        detail: Math.round(originAccessKm * 1000) + ' m estimated; mapped routes appear on the map when available.',
        startAt: cursor, endAt: cursor + originAccessMinutes * 60000, distanceKm: originAccessKm,
        from: state.places.origin, to: first.boardStop});
      cursor += originAccessMinutes * 60000;
    }
    entries.forEach((entry, index) => {
      if (entry.boardTime > cursor + 2 * 60000) {
        legs.push({mode: 'wait', title: 'Wait at ' + entry.boardStop.name,
          detail: 'Scheduled departure ' + clockAt(new Date(entry.boardTime)) + '.',
          startAt: cursor, endAt: entry.boardTime});
      }
      const colors = routeColors(entry.route);
      const routeName = entry.route.route_short_name || entry.ref.route_id;
      const serviceName = entry.ref.stop_headsign || entry.ref.trip_headsign || 'your destination';
      legs.push({mode: entry.serviceMode, title: 'Take ' + modeLabel(entry.serviceMode) + ' ' + routeName + ' toward ' + serviceName,
        detail: 'Board ' + entry.boardStop.name + '; alight at ' + entry.toStop.name + ' after ' + (entry.alightIndex - entry.boardIndex) + ' stops.',
        startAt: entry.boardTime, endAt: entry.alightTime, from: entry.boardStop, to: entry.toStop,
        routeCode: routeName, headsign: serviceName, routeColor: colors.background,
        stopCount: entry.alightIndex - entry.boardIndex, shapeId: entry.ref.shape_id || entry.segment.info.shape_id || '',
        tripId: entry.ref.trip_id,
        stopPath: entry.segment.times.slice(entry.boardIndex, entry.alightIndex + 1)
          .map(time => getStopById(catalog, time.stop_id)).filter(Boolean)});
      cursor = entry.alightTime;
      if (index + 1 < entries.length) {
        const next = entries[index + 1];
        const walkMinutes = minutesForWalk(entry.transferWalk);
        if (walkMinutes > 0) {
          legs.push({mode: 'walk', title: 'Walk to your next service',
            detail: Math.round(entry.transferWalk * 1000) + ' m estimated transfer walk.',
            startAt: cursor, endAt: cursor + walkMinutes * 60000, distanceKm: entry.transferWalk,
            from: entry.toStop, to: next.boardStop});
        }
        if (next.boardTime > cursor + (walkMinutes + 2) * 60000) {
          legs.push({mode: 'wait', title: 'Wait for ' + modeLabel(next.serviceMode) + ' ' + (next.route.route_short_name || next.ref.route_id),
            detail: 'Scheduled departure ' + clockAt(new Date(next.boardTime)) + '.',
            startAt: cursor + walkMinutes * 60000, endAt: next.boardTime});
        }
        cursor = next.boardTime;
      }
    });
    if (destinationAccessMinutes > 0) {
      legs.push({mode: destinationAccessMode, title: (destinationAccessMode === 'cycle' ? 'Cycle to ' : 'Walk to ') + state.places.destination.name,
        detail: Math.round(destinationAccessKm * 1000) + ' m estimated; mapped routes appear on the map when available.',
        startAt: last.alightTime, endAt: destinationArrival, distanceKm: destinationAccessKm,
        from: alightStop, to: state.places.destination});
    }
    const routeModes = entries.map(entry => entry.serviceMode);
    const requirements = [...new Set(routeModes.concat(cycleKm > .03 ? ['cycle'] : []))];
    const tags = [];
    if (originAccessKm > .04) tags.push([originAccessMode, originAccessMode === 'cycle' ? 'Cycle' : 'Walk']);
    entries.forEach((entry, index) => {
      if (index > 0 && entries[index - 1].transferWalk > .04) tags.push(['walk', 'Transfer']);
      const colors = routeColors(entry.route);
      tags.push(['transit', modeLabel(entry.serviceMode) + ' ' + (entry.route.route_short_name || entry.ref.route_id), colors.background, colors.text]);
    });
    if (destinationAccessKm > .04) tags.push([destinationAccessMode, destinationAccessMode === 'cycle' ? 'Cycle' : 'Walk']);
    const tripIds = entries.map(entry => entry.ref.trip_id).filter(Boolean);
    return {
      id: 'service:' + tripIds.join(':'), source: 'transit',
      title: routeModes.map(modeLabel).join(' + ') + ' journey',
      subtitle: first.boardStop.name + ' to ' + alightStop.name,
      duration: Math.max(1, Math.ceil((destinationArrival - departureAt) / 60000)),
      departureAt, arrivalAt: destinationArrival, transferCount: segments.length - 1,
      walkKm, cycleKm, requirements, accessible, vehicleStatus,
      connectionWait: Number.isFinite(tightestConnection) ? Math.max(0, Math.round(tightestConnection)) : 0,
      connectionBuffer: connectionBuffer(), tags, legs, firstServiceDate: segments[0].ref.serviceDate,
      geometry: [state.places.origin, ...entries.flatMap(entry => [entry.boardStop, entry.toStop]), state.places.destination].filter(Boolean),
      routeIds: entries.map(entry => entry.ref.route_id), tripIds,
      shapeIds: legs.filter(leg => leg.shapeId).map(leg => leg.shapeId)
    };
  }
  async function searchScheduledJourneys(origin, destination, target) {
    const date = $('#travel-time').value.slice(0, 10) || nzDate();
    const hour = Number(($('#travel-time').value.split('T')[1] || '12:00').slice(0, 2));
    const requestedAt = target.getTime();
    const mode = state.timeMode;
    const active = new Set($$('[data-mode]').filter(input => input.checked).map(input => input.dataset.mode));
    const maxWalk = Number($('#max-walk').value);
    const results = [];
    state.searchMessage = '';
    if (active.has('walk')) {
      const route = buildWalkRoute(origin, destination, 'walk', requestedAt);
      if (route) results.push(route);
    }
    if (active.has('cycle')) {
      const route = buildWalkRoute(origin, destination, 'cycle', requestedAt);
      if (route) results.push(route);
    }
    const transitModes = selectedTransitModes();
    if (!transitModes.size) return results;
    try {
    const [catalog, routeCatalog] = await Promise.all([loadStopCatalog(date), loadRouteCatalog()]);
    const stepFree = $('#step-free').checked;
    const allowCycleAccess = active.has('cycle');
    // Search enough nearby stops to include less-obvious hubs and platforms.
    // Dense destinations need a wider set for matching arrivals; this only
    // enlarges the in-memory match set and adds no schedule requests.
    const candidateLimit = 24;
    const destinationCandidateLimit = 120;
    const starts = stopCandidates(origin, catalog, maxWalk, stepFree, allowCycleAccess, candidateLimit);
    const ends = stopCandidates(destination, catalog, maxWalk, stepFree, allowCycleAccess, destinationCandidateLimit);
    if (!starts.length || !ends.length) {
      state.searchMessage = stepFree
        ? 'No nearby stops with recorded step-free boarding information were found within this walking limit.'
        : 'No scheduled stops were found within this walking limit. Increase the walking limit or set locations closer to the network.';
      return results;
    }
    const windows = serviceWindows(date, hour, state.timeMode);
    const firstRequests = await Promise.allSettled(starts.flatMap(stop => windows.map(async window => ({
      items: await stopTrips(stop, window), stop, window
    }))));
    const firstResponses = firstRequests.filter(result => result.status === 'fulfilled').map(result => result.value);
    if (!firstResponses.length && firstRequests.length) {
      const failure = firstRequests.find(result => result.status === 'rejected');
      state.searchMessage = localGtfsLoadMessage(failure && failure.reason);
      return results;
    }
    let refs = firstResponses.flatMap(result => result.items);
    refs = refs.filter(item => {
      const route = routeCatalog.get(item.route_id);
      const mode = routeMode(route);
      if (!transitModes.has(mode)) return false;
      const departure = scheduledTime(item.serviceDate, item, 'departure_time');
      if (state.timeMode === 'depart') {
        const boardStop = item.boardStop || {};
        const accessKm = Number(boardStop.walkKm || 0) + Number(boardStop.cycleKm || 0);
        const accessMode = boardStop.accessMode || 'walk';
        return departure >= requestedAt + accessDurationMinutes(accessKm, accessMode) * 60000;
      }
      return departure <= requestedAt && departure >= requestedAt - 10 * 60 * 60000;
    });
    if (!refs.length) {
      state.searchMessage = 'Nearby stops were found, but no selected bus, train, or ferry is scheduled in this time window. Try another departure time or increase the walking limit.';
      return results;
    }
    const uniqueRefs = new Map();
    refs.forEach(ref => {
      const key = ref.trip_id + '|' + ref.stop_id;
      if (!uniqueRefs.has(key)) uniqueRefs.set(key, ref);
    });
    const compareFirstDeparture = (a, b) => {
      const aTime = scheduledTime(a.serviceDate, a, 'departure_time');
      const bTime = scheduledTime(b.serviceDate, b, 'departure_time');
      return state.timeMode === 'arrive' ? bTime - aTime : aTime - bTime;
    };
    const bestBoardRefByTrip = new Map();
    [...uniqueRefs.values()].forEach(ref => {
      const key = [ref.serviceDate, ref.route_id, ref.trip_id].join('|');
      const previous = bestBoardRefByTrip.get(key);
      const refAccess = Number(ref.boardStop && ref.boardStop.walkKm || 0) + Number(ref.boardStop && ref.boardStop.cycleKm || 0);
      const previousAccess = previous
        ? Number(previous.boardStop && previous.boardStop.walkKm || 0) + Number(previous.boardStop && previous.boardStop.cycleKm || 0)
        : Infinity;
      if (!previous || refAccess < previousAccess || refAccess === previousAccess && compareFirstDeparture(ref, previous) < 0) {
        bestBoardRefByTrip.set(key, ref);
      }
    });
    const orderedFirstRefs = [...bestBoardRefByTrip.values()].sort(compareFirstDeparture);
    const destinationName = normalizedSearchText(destination.name);
    const destinationAliases = destinationName.includes('waitemata') || destinationName.includes('britomart')
      ? ['waitemata', 'britomart', 'lower albert', 'te komititanga']
      : [];
    const destinationTerms = [...new Set(normalizedSearchText(destination.name).split(' ').concat(destinationAliases))]
      .filter(term => term.length > 3 && !['station', 'terminal', 'bus', 'train', 'ferry'].includes(term));
    // Sample directions within each mode before filling the remaining quota.
    // This preserves direct routes such as NX1 when nearby buses run more often.
    const firstRefLimits = {train: 16, bus: 120, ferry: 8};
    const refsPerDirection = 12;
    const sampleDirectionRefs = refs => {
      const count = Math.min(refsPerDirection, refs.length);
      if (state.timeMode !== 'arrive' || count === refs.length) return refs.slice(0, count);
      const selected = [];
      for (let index = 0; index < count; index++) {
        const position = Math.round(index * (refs.length - 1) / (count - 1));
        selected.push(refs[position]);
      }
      return selected;
    };
    const firstRefs = Object.keys(firstRefLimits).flatMap(mode => {
      const modeRefs = orderedFirstRefs.filter(ref => routeMode(routeCatalog.get(ref.route_id)) === mode);
      const groups = new Map();
      modeRefs.forEach(ref => {
        const route = routeCatalog.get(ref.route_id) || {};
        const direction = normalizedSearchText(ref.trip_headsign || ref.stop_headsign || '') || 'direction-unknown';
        const key = String(ref.route_id) + '|' + direction;
        if (!groups.has(key)) groups.set(key, {refs: [], matchesDestination: false});
        const group = groups.get(key);
        group.refs.push(ref);
        const directionText = normalizedSearchText([ref.trip_headsign, ref.stop_headsign, route.route_long_name, route.route_short_name]
          .filter(Boolean).join(' '));
        if (destinationTerms.some(term => directionText.includes(term))) group.matchesDestination = true;
      });
      const directions = [...groups.values()].sort((a, b) => Number(b.matchesDestination) - Number(a.matchesDestination) ||
        compareFirstDeparture(a.refs[0], b.refs[0]));
      directions.forEach(group => { group.refs = sampleDirectionRefs(group.refs); });
      const selected = [];
      // Spread arrive-by departures across the full lookback window so an
      // earlier first leg can still be considered when it makes a connection.
      for (let depth = 0; depth < refsPerDirection && selected.length < firstRefLimits[mode]; depth++) {
        directions.forEach(group => {
          if (group.refs[depth] && selected.length < firstRefLimits[mode]) selected.push(group.refs[depth]);
        });
      }
      if (selected.length < firstRefLimits[mode]) {
        const selectedIds = new Set(selected.map(ref => ref.serviceDate + '|' + ref.trip_id + '|' + ref.stop_id));
        modeRefs.forEach(ref => {
          const key = ref.serviceDate + '|' + ref.trip_id + '|' + ref.stop_id;
          if (selected.length < firstRefLimits[mode] && !selectedIds.has(key)) {
            selected.push(ref);
            selectedIds.add(key);
          }
        });
      }
      return selected;
    }).sort(compareFirstDeparture);
    const needInfo = profile() !== 'none' || stepFree;
    const firstRecords = (await Promise.all(firstRefs.map(async ref => {
      try {
        const [times, info] = await Promise.all([tripTimes(ref.trip_id), needInfo ? tripInfo(ref.trip_id) : Promise.resolve({})]);
        return {ref, times, info};
      } catch { return null; }
    }))).filter(Boolean);
    const endById = new Map(ends.map(stop => [stop.id, stop]));
    const startRecordByTrip = new Map(firstRecords.map(record => [record.ref.trip_id + '|' + record.ref.stop_id, record]));
    firstRecords.forEach(record => {
      const boardIndex = tripStopIndex(record.times, record.ref.stop_id, record.ref.stop_sequence);
      if (boardIndex < 0) return;
      record.times.slice(boardIndex + 1).forEach(time => {
        const endStop = endById.get(time.stop_id);
        if (!endStop) return;
        const route = makeTransitRoute(record.ref, null, record.times, null, endStop, catalog, routeCatalog, requestedAt, state.timeMode, record.info, null);
        if (route) results.push(route);
      });
    });
    const transferPool = [];
    const directDistance = distanceKm(origin, destination);
    firstRecords.forEach(record => {
      const boardIndex = tripStopIndex(record.times, record.ref.stop_id, record.ref.stop_sequence);
      if (boardIndex < 0) return;
      const onwardStops = record.times.slice(boardIndex + 1, boardIndex + 41);
      onwardStops.forEach((time, index) => {
        const stop = getStopById(catalog, time.stop_id);
        if (!stop || endById.has(stop.id) || stop.locationType !== 0) return;
        if (distanceKm(origin, stop) < .3) return;
        const destWalk = Math.min(...ends.map(end => estimatedWalkKm(stop, end)));
        const at = scheduledTime(record.ref.serviceDate, time, 'arrival_time');
        const detour = distanceKm(origin, stop) + distanceKm(stop, destination) - directDistance;
        const progress = (index + 1) / onwardStops.length;
        const rank = Math.min(destWalk, 15) * .08 + Math.max(0, detour) * .2 + (1 - progress) * .75;
        transferPool.push({record, stop, time, sequence: time.stop_sequence, destWalk, at, progress, rank});
      });
    });
    transferPool.sort((a, b) => a.rank - b.rank);
    const transferPairs = [];
    const seenTransfer = new Set();
    const terminalGroups = new Map();
    transferPool.filter(item => item.progress >= .75).forEach(item => {
      const key = item.record.ref.route_id + '|' + item.stop.id;
      if (!terminalGroups.has(key)) terminalGroups.set(key, []);
      terminalGroups.get(key).push(item);
    });
    const terminalSamples = [...terminalGroups.values()].map(group => {
      const byTrip = [...new Map(group.map(item => [item.record.ref.trip_id, item])).values()]
        .sort((a, b) => state.timeMode === 'arrive' ? b.at - a.at : a.at - b.at);
      const count = Math.min(state.timeMode === 'arrive' ? 3 : 2, byTrip.length);
      return Array.from({length: count}, (_, index) => byTrip[
        count === byTrip.length || count === 1 ? index : Math.round(index * (byTrip.length - 1) / (count - 1))
      ]);
    });
    const terminalPairBudget = state.timeMode === 'arrive' ? 18 : 6;
    for (let depth = 0; depth < 3 && transferPairs.length < terminalPairBudget; depth++) {
      terminalSamples.forEach(group => {
        if (group[depth] && transferPairs.length < terminalPairBudget) {
          const item = group[depth];
          const key = item.record.ref.trip_id + '|' + item.stop.id;
          if (!seenTransfer.has(key)) {
            seenTransfer.add(key);
            transferPairs.push(item);
          }
        }
      });
    }
    const addTransferPair = item => {
      const key = item.record.ref.trip_id + '|' + item.stop.id;
      if (!seenTransfer.has(key)) {
        seenTransfer.add(key);
        transferPairs.push(item);
      }
    };
    const transferPairLimit = state.timeMode === 'arrive' ? 36 : 12;
    if (state.timeMode === 'arrive') {
      const midPairsByTrip = new Map();
      transferPool.filter(item => item.progress >= .35 && item.progress <= .7).forEach(item => {
        const key = item.record.ref.trip_id;
        const previous = midPairsByTrip.get(key);
        const score = Math.abs(item.progress - .55) + item.rank * .01;
        if (!previous || score < previous.score) midPairsByTrip.set(key, {item, score});
      });
      midPairsByTrip.forEach(({item}) => {
        if (transferPairs.length < transferPairLimit) addTransferPair(item);
      });
    }
    transferPool.forEach(item => {
      if (transferPairs.length < transferPairLimit) addTransferPair(item);
    });
    const secondCandidates = [];
    const transferBoardingStops = catalog.filter(stop => stop.locationType === 0);
    const transferDepartureRequests = new Map();
    await Promise.all(transferPairs.map(async pair => {
      const transferSeconds = Math.max(0, serviceSeconds(pair.time.arrival_time, pair.time.arrival_time_seconds));
      const start = Math.min(29, Math.floor(transferSeconds / 3600));
      const window = {date: pair.record.ref.serviceDate, start, range: Math.max(1, Math.min(4, 30 - start))};
      const nearbyBoardingStops = transferBoardingCandidates(pair.stop, transferBoardingStops, maxWalk, transitModes, 24);
      await Promise.all(nearbyBoardingStops.map(async ({stop, walkKm}) => {
        const cacheKey = [stop.id, window.date, window.start, window.range].join('|');
        let request = transferDepartureRequests.get(cacheKey);
        if (!request) {
          request = stopTrips(stop, window);
          transferDepartureRequests.set(cacheKey, request);
        }
        try {
          const departures = await request;
          departures.forEach(ref => {
            if (ref.trip_id === pair.record.ref.trip_id) return;
            const route = routeCatalog.get(ref.route_id);
            if (!transitModes.has(routeMode(route))) return;
            const leave = scheduledTime(ref.serviceDate, ref, 'departure_time');
            const walkMin = minutesForWalk(walkKm);
            const earliest = pair.at + walkMin * 60000;
            if (leave < earliest) return;
            if (state.timeMode === 'depart' && leave > requestedAt + 10 * 60 * 60000) return;
            if (state.timeMode === 'arrive' && leave > requestedAt) return;
            secondCandidates.push({
              ref: Object.assign({}, ref, {transferStop: pair.stop, transferSequence: pair.sequence}),
              pair
            });
          });
        } catch {}
      }));
    }));
    const secondUnique = new Map();
    secondCandidates.forEach(candidate => {
      const key = candidate.ref.trip_id + '|' + candidate.ref.stop_id;
      if (!secondUnique.has(key)) secondUnique.set(key, candidate);
    });
    const rankedSecondCandidates = [...secondUnique.values()].map(candidate => {
      const route = routeCatalog.get(candidate.ref.route_id) || {};
      const headsign = normalizedSearchText([candidate.ref.trip_headsign, candidate.ref.stop_headsign]
        .filter(Boolean).join(' '));
      const direction = normalizedSearchText([
        candidate.ref.trip_headsign, candidate.ref.stop_headsign,
        route.route_long_name, route.route_short_name
      ].filter(Boolean).join(' '));
      return {
        candidate,
        towardDestination: destinationTerms.some(term => headsign.includes(' to ' + term)),
        destinationMatch: destinationTerms.some(term => direction.includes(term)),
        departure: scheduledTime(candidate.ref.serviceDate, candidate.ref, 'departure_time'),
        transferRank: Number(candidate.pair.rank) || 0
      };
    }).sort((a, b) => Number(b.towardDestination) - Number(a.towardDestination) ||
      Number(b.destinationMatch) - Number(a.destinationMatch) ||
      a.transferRank - b.transferRank ||
      (state.timeMode === 'arrive' ? b.departure - a.departure : a.departure - b.departure));
    const secondRefsByRouteDirection = new Map();
    rankedSecondCandidates.forEach(item => {
      const routeId = String(item.candidate.ref.route_id || '');
      const headsign = normalizedSearchText(item.candidate.ref.trip_headsign || item.candidate.ref.stop_headsign || '');
      const routeDirection = routeId + '|' + (headsign || 'direction-unknown');
      if (!secondRefsByRouteDirection.has(routeDirection)) secondRefsByRouteDirection.set(routeDirection, []);
      secondRefsByRouteDirection.get(routeDirection).push(item.candidate);
    });
    secondRefsByRouteDirection.forEach(directionRefs => {
      directionRefs.sort((a, b) => compareFirstDeparture(a.ref, b.ref));
      const sampled = sampleDirectionRefs(directionRefs);
      directionRefs.splice(0, directionRefs.length, ...sampled);
    });
    const secondRefs = [];
    for (let depth = 0; depth < 12; depth++) {
      secondRefsByRouteDirection.forEach(directionRefs => {
        if (directionRefs[depth]) secondRefs.push(directionRefs[depth]);
      });
    }
    const secondJourneyRecords = [];
    const secondRefBatchSize = 64;
    for (let offset = 0; offset < secondRefs.length; offset += secondRefBatchSize) {
      const batch = secondRefs.slice(offset, offset + secondRefBatchSize);
      await Promise.all(batch.map(async candidate => {
        try {
          const [times, info] = await Promise.all([tripTimes(candidate.ref.trip_id), needInfo ? tripInfo(candidate.ref.trip_id) : Promise.resolve({})]);
          const boardIndex = tripStopIndex(times, candidate.ref.stop_id, candidate.ref.stop_sequence);
          if (boardIndex < 0) return;
          const path = [candidate.pair.record, {ref: candidate.ref, times, info}];
          secondJourneyRecords.push({candidate, times, info, boardIndex, path});
          times.slice(boardIndex + 1).forEach(time => {
            const endStop = endById.get(time.stop_id);
            if (!endStop) return;
            const route = makeTransitRoute(candidate.pair.record.ref, candidate.ref, candidate.pair.record.times, times,
              endStop, catalog, routeCatalog, requestedAt, state.timeMode, candidate.pair.record.info, info);
            if (route) results.push(route);
          });
        } catch {}
      }));
    }
    const makeFurtherTransferPairs = (journeyRecords, maxPairs) => {
      const pool = [];
      journeyRecords.forEach(journey => {
        const onwardStops = journey.times.slice(journey.boardIndex + 1, journey.boardIndex + 41);
        onwardStops.forEach((time, index) => {
          const stop = getStopById(catalog, time.stop_id);
          if (!stop || endById.has(stop.id) || stop.locationType !== 0) return;
          if (distanceKm(origin, stop) < .3) return;
          const destWalk = Math.min(...ends.map(end => estimatedWalkKm(stop, end)));
          const at = scheduledTime(journey.path[journey.path.length - 1].ref.serviceDate, time, 'arrival_time');
          const detour = distanceKm(origin, stop) + distanceKm(stop, destination) - directDistance;
          const progress = (index + 1) / onwardStops.length;
          const rank = Math.min(destWalk, 15) * .08 + Math.max(0, detour) * .2 + (1 - progress) * .75;
          pool.push({record: journey.path[journey.path.length - 1], path: journey.path,
            stop, time, sequence: time.stop_sequence, destWalk, at, progress, rank});
        });
      });
      pool.sort((a, b) => a.rank - b.rank);
      const selected = [];
      const seen = new Set();
      const add = pair => {
        const key = pair.record.ref.trip_id + '|' + pair.stop.id;
        if (seen.has(key) || selected.length >= maxPairs) return;
        seen.add(key);
        selected.push(pair);
      };
      const terminalGroups = new Map();
      pool.filter(item => item.progress >= .75).forEach(item => {
        const key = item.record.ref.route_id + '|' + item.stop.id;
        if (!terminalGroups.has(key)) terminalGroups.set(key, []);
        terminalGroups.get(key).push(item);
      });
      const terminalSamples = [...terminalGroups.entries()].map(([key, group]) => {
        const byTrip = [...new Map(group.map(item => [item.record.ref.trip_id, item])).values()]
          .sort((a, b) => mode === 'arrive' ? b.at - a.at : a.at - b.at);
        const count = Math.min(4, byTrip.length);
        const samples = Array.from({length: count}, (_, index) => byTrip[
          count === byTrip.length ? index : Math.round(index * (byTrip.length - 1) / (count - 1))
        ]);
        const sample = byTrip[0];
        const serviceMode = routeMode(routeCatalog.get(sample.record.ref.route_id));
        const hubStop = /waitemata|lower albert|britomart|hibiscus coast|albany bus station|constellation|westgate/i
          .test(sample.stop.name);
        const majorStop = /station|terminal|interchange|transport cent(?:re|er)|park and ride/i.test(sample.stop.name);
        const priority = hubStop ? 0 : serviceMode === 'train' ? 1 : majorStop ? 2 : 3;
        return {key, samples, priority, stopName: sample.stop.name,
          rank: Math.min(...group.map(item => item.rank))};
      }).sort((a, b) => a.priority - b.priority || a.rank - b.rank || a.key.localeCompare(b.key));
      const terminalBudget = Math.min(maxPairs, Math.max(8, Math.ceil(maxPairs * .6)));
      const strategicGroups = terminalSamples.filter(group => /hibiscus coast/i.test(group.stopName));
      strategicGroups.forEach(group => group.samples.forEach(sample => { if (selected.length < terminalBudget) add(sample); }));
      const hubGroups = terminalSamples.filter(group => group.priority === 0 && !/hibiscus coast/i.test(group.stopName));
      hubGroups.forEach(group => { if (group.samples[0] && selected.length < terminalBudget) add(group.samples[0]); });
      for (let depth = 1; depth < 4 && selected.length < terminalBudget; depth++) {
        hubGroups.forEach(group => { if (group.samples[depth] && selected.length < terminalBudget) add(group.samples[depth]); });
      }
      const priorityGroups = terminalSamples.filter(group => group.priority === 1 || group.priority === 2);
      for (let depth = 0; depth < 4 && selected.length < terminalBudget; depth++) {
        priorityGroups.forEach(group => { if (group.samples[depth] && selected.length < terminalBudget) add(group.samples[depth]); });
      }
      for (const group of terminalSamples) {
        if (selected.length >= terminalBudget) break;
        if (group.samples[0]) add(group.samples[0]);
      }
      if (mode === 'arrive') {
        const middle = new Map();
        pool.filter(item => item.progress >= .35 && item.progress <= .7).forEach(item => {
          const key = item.record.ref.trip_id;
          const score = Math.abs(item.progress - .55) + item.rank * .01;
          if (!middle.has(key) || score < middle.get(key).score) middle.set(key, {item, score});
        });
        middle.forEach(({item}) => add(item));
      }
      pool.forEach(add);
      return selected;
    };
    const loadNextServices = async (pairs, candidateLimit = 12) => {
      const candidates = [];
      const departureRequests = new Map();
      await Promise.all(pairs.map(async pair => {
        const transferSeconds = Math.max(0, serviceSeconds(pair.time.arrival_time, pair.time.arrival_time_seconds));
        const start = Math.min(29, Math.floor(transferSeconds / 3600));
        const window = {date: pair.record.ref.serviceDate, start, range: Math.max(1, Math.min(4, 30 - start))};
        const nearbyBoardingStops = transferBoardingCandidates(pair.stop, transferBoardingStops, maxWalk, transitModes, candidateLimit);
        await Promise.all(nearbyBoardingStops.map(async ({stop, walkKm}) => {
          const cacheKey = [stop.id, window.date, window.start, window.range].join('|');
          let request = departureRequests.get(cacheKey);
          if (!request) {
            request = stopTrips(stop, window);
            departureRequests.set(cacheKey, request);
          }
          try {
            const departures = await request;
            departures.forEach(ref => {
              if (pair.path.some(segment => segment.ref.trip_id === ref.trip_id)) return;
              const route = routeCatalog.get(ref.route_id);
              if (!transitModes.has(routeMode(route))) return;
              const leave = scheduledTime(ref.serviceDate, ref, 'departure_time');
              const earliest = pair.at + minutesForWalk(walkKm) * 60000;
              if (leave < earliest) return;
              if (mode === 'depart' && leave > requestedAt + 10 * 60 * 60000) return;
              if (mode === 'arrive' && leave > requestedAt) return;
              candidates.push({ref: Object.assign({}, ref, {transferStop: pair.stop, transferSequence: pair.sequence}), pair});
            });
          } catch {}
        }));
      }));
      const unique = new Map();
      candidates.forEach(candidate => {
        const key = candidate.ref.trip_id + '|' + candidate.ref.stop_id;
        if (!unique.has(key)) unique.set(key, candidate);
      });
      const ranked = [...unique.values()].map(candidate => {
        const route = routeCatalog.get(candidate.ref.route_id) || {};
        const direction = normalizedSearchText([candidate.ref.trip_headsign, candidate.ref.stop_headsign,
          route.route_long_name, route.route_short_name].filter(Boolean).join(' '));
        const headsign = normalizedSearchText(candidate.ref.trip_headsign || candidate.ref.stop_headsign || '');
        return {candidate,
          towardDestination: destinationTerms.some(term => headsign.includes(' to ' + term)),
          destinationMatch: destinationTerms.some(term => direction.includes(term)),
          departure: scheduledTime(candidate.ref.serviceDate, candidate.ref, 'departure_time'),
          transferRank: Number(candidate.pair.rank) || 0};
      }).sort((a, b) => Number(b.towardDestination) - Number(a.towardDestination) ||
        Number(b.destinationMatch) - Number(a.destinationMatch) || a.transferRank - b.transferRank ||
        (mode === 'arrive' ? b.departure - a.departure : a.departure - b.departure));
      const byDirection = new Map();
      ranked.forEach(item => {
        const routeId = String(item.candidate.ref.route_id || '');
        const headsign = normalizedSearchText(item.candidate.ref.trip_headsign || item.candidate.ref.stop_headsign || '');
        const key = routeId + '|' + (headsign || 'direction-unknown');
        if (!byDirection.has(key)) byDirection.set(key, []);
        byDirection.get(key).push(item.candidate);
      });
      const selected = [];
      byDirection.forEach(group => {
        group.sort((a, b) => {
          const aTime = scheduledTime(a.ref.serviceDate, a.ref, 'departure_time');
          const bTime = scheduledTime(b.ref.serviceDate, b.ref, 'departure_time');
          return mode === 'arrive' ? bTime - aTime : aTime - bTime;
        });
        const count = Math.min(16, group.length);
        for (let index = 0; index < count; index++) {
          const position = count === group.length ? index : Math.round(index * (group.length - 1) / (count - 1));
          selected.push(group[position]);
        }
      });
      return selected.slice(0, 400);
    };
    const loadJourneyRecords = async (candidates, previousPaths) => {
      const recordsForJourney = [];
      const batchSize = 48;
      for (let offset = 0; offset < candidates.length; offset += batchSize) {
        await Promise.all(candidates.slice(offset, offset + batchSize).map(async (candidate, index) => {
          try {
            const [times, info] = await Promise.all([tripTimes(candidate.ref.trip_id), needInfo ? tripInfo(candidate.ref.trip_id) : Promise.resolve({})]);
            const boardIndex = tripStopIndex(times, candidate.ref.stop_id, candidate.ref.stop_sequence);
            if (boardIndex < 0) return;
            const path = candidate.pair.path.concat({ref: candidate.ref, times, info});
            recordsForJourney.push({candidate, times, info, boardIndex, path});
          } catch {}
        }));
      }
      return recordsForJourney;
    };
    if (secondJourneyRecords.length) {
      const thirdTransferPairs = makeFurtherTransferPairs(secondJourneyRecords, mode === 'arrive' ? 24 : 16);
      const thirdCandidates = await loadNextServices(thirdTransferPairs, 12);
      const thirdJourneyRecords = await loadJourneyRecords(thirdCandidates);
      thirdJourneyRecords.forEach(journey => {
        journey.times.slice(journey.boardIndex + 1).forEach(time => {
          const endStop = endById.get(time.stop_id);
          if (!endStop) return;
          const route = makeMultiTransitRoute(journey.path, endStop, catalog, routeCatalog, requestedAt, mode);
          if (route) results.push(route);
        });
      });
      const fourthTransferPairs = makeFurtherTransferPairs(thirdJourneyRecords, mode === 'arrive' ? 16 : 10);
      if (fourthTransferPairs.length) {
        const fourthCandidates = await loadNextServices(fourthTransferPairs, 12);
        const fourthJourneyRecords = await loadJourneyRecords(fourthCandidates);
        fourthJourneyRecords.forEach(journey => {
          journey.times.slice(journey.boardIndex + 1).forEach(time => {
            const endStop = endById.get(time.stop_id);
            if (!endStop) return;
            const route = makeMultiTransitRoute(journey.path, endStop, catalog, routeCatalog, requestedAt, mode);
            if (route) results.push(route);
          });
        });
      }
    }
    const uniqueRoutes = new Map();
    results.forEach(route => {
      const key = route.id;
      if (!uniqueRoutes.has(key) || route.duration < uniqueRoutes.get(key).duration) uniqueRoutes.set(key, route);
    });
    const journeys = [...uniqueRoutes.values()];
    state.searchMessage = journeys.some(route => route.source === 'transit')
      ? ''
      : 'Nearby stop departures were checked, but no transit connection matched this time and walking limit. Try another departure time or increase the walking limit.';
    return journeys.sort((a, b) => a.duration - b.duration).slice(0, 20);
    } catch (error) {
      state.searchMessage = localGtfsLoadMessage(error);
      return results;
    }
  }
  function getSelectedRoute() { return state.routes.find(route => route.id === state.selectedRoute) || null; }
  function profile() { return $('#vehicle-profile').value; }
  function allowedRoutes() {
    const active = new Set($$('[data-mode]').filter(input => input.checked).map(input => input.dataset.mode));
    const maxWalk = Number($('#max-walk').value);
    const stepFreeOnly = $('#step-free').checked;
    return state.routes.filter(route => {
      if (!route.requirements.every(mode => active.has(mode))) return false;
      if (stepFreeOnly && route.accessible !== true) return false;
      if (route.source === 'transit' && route.walkKm > maxWalk) return false;
      if ((profile() === 'bike' || profile() === 'ebike') && route.vehicleStatus === 'unavailable') {
        return false;
      }
      if ((profile() === 'folding' || profile() === 'scooter') && route.vehicleStatus === 'unavailable') return false;
      return true;
    });
  }
  function sortedRoutes(routes) {
    const sort = $('#sort-routes').value;
    const copy = [...routes];
    if (sort === 'fastest') return copy.sort((a, b) => a.duration - b.duration);
    if (sort === 'transfers') return copy.sort((a, b) => a.transferCount - b.transferCount || a.duration - b.duration);
    if (sort === 'walking') return copy.sort((a, b) => a.walkKm - b.walkKm);
    if (sort === 'cycling') return copy.sort((a, b) => a.cycleKm - b.cycleKm || a.duration - b.duration);
    if (sort === 'accessible') return copy.sort((a, b) => Number(b.accessible === true) - Number(a.accessible === true) || a.duration - b.duration);
    if (sort === 'reliable') return copy.sort((a, b) => a.transferCount - b.transferCount || b.connectionWait - a.connectionWait || a.duration - b.duration);
    const overallScore = route => route.duration + route.transferCount * 12 + route.walkKm * 3 +
      (route.transferCount && route.connectionWait < route.connectionBuffer ? route.connectionBuffer - route.connectionWait : 0) +
      (profile() !== 'none' && route.source === 'transit' && route.vehicleStatus === 'uncertain' ? 18 : 0);
    return copy.sort((a, b) => overallScore(a) - overallScore(b));
  }
  function cardMarkup(route) {
    const selected = route.id === state.selectedRoute;
    const chips = route.tags.map((tag, index) =>
      (index ? '<span class="leg-arrow" aria-hidden="true">&gt;</span>' : '') +
      '<span class="leg-chip leg-chip--' + tag[0] + '"' + (tag[2] ? ' style="background-color:' + tag[2] + ';color:' + tag[3] + '"' : '') + '>' + escapeHtml(tag[1]) + '</span>').join('');
    const vehicleLabels = {bike: 'Bike', ebike: 'E-bike', folding: 'Folding-bike', scooter: 'E-scooter'};
    const selectedVehicle = vehicleLabels[profile()];
    const compatibility = route.source !== 'transit' || !selectedVehicle ? '' : route.vehicleStatus === 'compatible'
      ? '<span class="route-compatibility route-compatibility--permitted">' + selectedVehicle + ' carriage recorded in GTFS</span>'
      : route.vehicleStatus === 'uncertain'
        ? '<span class="route-compatibility route-compatibility--uncertain">' + selectedVehicle + ' carriage unconfirmed</span>'
        : '<span class="route-compatibility route-compatibility--unavailable">' + selectedVehicle + ' not compatible</span>';
    const walkLabel = route.walkKm < 1 ? Math.round(route.walkKm * 1000) + ' m walk' : route.walkKm.toFixed(1) + ' km walk';
    const cycleLabel = route.cycleKm ? ' | ' + route.cycleKm.toFixed(1) + ' km cycle' : '';
    const hint = route.source === 'transit'
      ? (route.transferCount
        ? route.connectionWait < route.connectionBuffer
          ? 'Short connection: ' + route.connectionWait + ' min after estimated walk'
          : 'Scheduled services; connection included'
        : 'Scheduled Auckland Transport service')
      : 'Time and distance estimated; mapped paths shown when available';
    return '<button class="route-card' + (selected ? ' is-selected' : '') + '" type="button" data-route="' + escapeHtml(route.id) + '" aria-pressed="' + selected + '">' +
      '<span class="route-radio" aria-hidden="true"></span><span class="route-main"><span class="route-topline"><span><span class="route-name">' + escapeHtml(route.title) + '</span><span class="route-label">' + escapeHtml(route.subtitle) + '</span></span><span class="route-duration">' + route.duration + ' min<small>Arrive ' + escapeHtml(arrivalFor(route)) + '</small></span></span>' +
      '<span class="route-legs">' + chips + '</span>' + compatibility + '<span class="route-metrics"><span class="route-metric"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>' + route.transferCount + ' transfer' + (route.transferCount === 1 ? '' : 's') + '</span><span class="route-metric"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="17" r="3"/><circle cx="18" cy="17" r="3"/><path d="m6 17 5-9 4 9H6m5-9h4m0 0 3 9"/></svg>' + escapeHtml(walkLabel + cycleLabel) + '</span><span class="route-metric metric-highlight">' + escapeHtml(hint) + '</span></span></span></button>';
  }
  function renderRoutes() {
    const routes = sortedRoutes(allowedRoutes());
    const list = $('#route-list');
    $('#journey-form').setAttribute('aria-busy', String(state.searchPending));
    $('#journey-form .plan-button').disabled = state.searchPending;
    if (!routes.some(route => route.id === state.selectedRoute)) state.selectedRoute = routes.length ? routes[0].id : '';
    renderLiveServiceInfo();
    $('#option-count').textContent = state.searchPending
      ? 'Searching scheduled services and route estimates...'
      : !state.hasSearched
        ? 'Plan a journey to see results'
        : routes.length + ' journey option' + (routes.length === 1 ? '' : 's');
    if (state.searchPending) {
      list.innerHTML = '<div class="empty-routes" role="status">Checking nearby stops and scheduled Auckland Transport trips...</div>';
      $('#route-detail').innerHTML = '';
      return;
    }
    if (!state.hasSearched) {
      list.innerHTML = '<div class="empty-routes">Choose your start and destination, then find journey options to check the scheduled network.</div>';
      $('#route-detail').innerHTML = '';
      return;
    }
    if (!routes.length) {
      const reason = state.searchMessage || ($('#step-free').checked
        ? 'No journey in this time window has step-free access recorded at every selected stop and service.'
        : profile() === 'bike' || profile() === 'ebike'
          ? 'No scheduled trips in this time window are confirmed to carry a full-size bike. Try another time or a folding-bike profile.'
          : 'No scheduled journey matched these modes and walking limits. Try a wider walking limit, another time, or more travel modes.');
      list.innerHTML = '<div class="empty-routes">' + escapeHtml(reason) + '</div>';
      $('#route-detail').innerHTML = '<p class="suggestion-status">Change the time or preferences and search again.</p>';
      return;
    }
    const transitMessage = selectedTransitModes().size && !routes.some(route => route.source === 'transit')
      ? '<div class="route-search-note" role="status"><strong>Public transport not found.</strong> ' + escapeHtml(state.searchMessage || 'No bus, train, or ferry option matched this time and walking limit. Try another time or increase the maximum walking distance.') + '</div>'
      : '';
    list.innerHTML = transitMessage + routes.map(cardMarkup).join('');
    renderDetails();
    refreshMap();
  }

  function baseTime() {
    const value = $('#travel-time').value;
    const date = value ? new Date(value) : new Date();
    return Number.isNaN(+date) ? new Date() : date;
  }
  function routeStart(route) { return new Date(route.departureAt); }
  function arrivalFor(route) {
    return new Intl.DateTimeFormat('en-NZ', {timeZone: 'Pacific/Auckland', hour: 'numeric', minute: '2-digit'}).format(new Date(route.arrivalAt));
  }
  function clockAt(date) {
    return new Intl.DateTimeFormat('en-NZ', {timeZone: 'Pacific/Auckland', hour: 'numeric', minute: '2-digit'}).format(date);
  }
  function routeSteps(route) { return route ? route.legs || [] : []; }
  function stepIcon(mode) {
    const paths = {
      walk: '<circle cx="14" cy="5" r="2"/><path d="m12 9-2 5 4 2 2 5m-6-7-4 3-2 4m7-11 4 2 3 1"/>',
      cycle: '<circle cx="6" cy="17" r="4"/><circle cx="18" cy="17" r="4"/><path d="m6 17 4-8 4 8H6m4-8h4m0 0 4 8"/>',
      wait: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
      transit: '<rect x="5" y="3" width="14" height="16" rx="3"/><path d="M5 11h14M8 22l3-3m5 3-3-3"/><circle cx="9" cy="15" r="1"/><circle cx="15" cy="15" r="1"/>'
    };
    return '<svg viewBox="0 0 24 24" aria-hidden="true">' + (paths[mode] || paths.transit) + '</svg>';
  }
  function renderDetails() {
    const route = getSelectedRoute();
    if (!route) { $('#route-detail').innerHTML = ''; return; }
    const steps = routeSteps(route);
    const stepMarkup = steps.map(step => {
      const duration = Math.max(0, Math.round((step.endAt - step.startAt) / 60000));
      const label = step.mode === 'wait'
        ? 'Scheduled wait'
        : ['bus', 'train', 'ferry'].includes(step.mode)
          ? modeLabel(step.mode) + ' - scheduled'
          : modeLabel(step.mode) + ' - approximate';
      return '<li class="detail-step"><span class="step-icon" aria-hidden="true">' + stepIcon(['bus', 'train', 'ferry'].includes(step.mode) ? 'transit' : step.mode) + '</span><span class="step-copy"><strong>' + escapeHtml(step.title) + '</strong><small>' + escapeHtml(label + ' - ' + step.detail) + '</small></span><span class="step-time">' + escapeHtml(clockAt(new Date(step.startAt))) + '<br>' + escapeHtml(duration + ' min') + '</span></li>';
    }).join('');
    const origin = state.places.origin ? state.places.origin.name : 'Start';
    const destination = state.places.destination ? state.places.destination.name : 'Destination';
    const vehicleNote = profile() === 'none' ? '' : route.vehicleStatus === 'uncertain'
      ? '<div class="compatibility-note"><span aria-hidden="true">i</span><span><strong>Vehicle compatibility is unconfirmed.</strong> The GTFS timetable does not confirm carriage for this service. Check AT rules before travelling.</span></div>'
      : route.vehicleStatus === 'compatible'
        ? '<div class="compatibility-note"><span aria-hidden="true">i</span><span><strong>Vehicle compatibility recorded as permitted.</strong> Check the operator rules and available capacity for your departure.</span></div>'
        : '';
    const accessText = route.accessible
      ? 'GTFS marks the selected services and stops step-free; lift status is not available.'
      : 'Step-free access is not confirmed for every leg.';
    const scheduled = route.source === 'transit'
      ? 'Times and stops come from the Auckland Transport scheduled timetable. Live delays, service alerts and fares are not connected. Walking and cycling times and distances are estimates; mapped routes appear where available.'
      : 'Walking and cycling times and distances are estimates. The map follows OpenStreetMap roads and paths when available.';
    $('#route-detail').innerHTML =
      '<div class="detail-summary"><span><strong>' + escapeHtml(route.title) + '</strong><small>' + escapeHtml(origin + ' to ' + destination) + '</small></span><span class="arrival-time">' + route.duration + ' min<small>Arrive ' + escapeHtml(arrivalFor(route)) + '</small></span></div>' +
      '<div class="detail-stats"><div class="detail-stat"><strong>' + route.walkKm.toFixed(1) + ' km</strong><small>walking (estimated)</small></div><div class="detail-stat"><strong>' + (route.cycleKm ? route.cycleKm.toFixed(1) + ' km' : '--') + '</strong><small>cycling (estimated)</small></div><div class="detail-stat"><strong>' + route.transferCount + '</strong><small>transfers (scheduled)</small></div></div>' +
      '<div class="detail-fare"><span>Fare estimate</span><strong>Not connected</strong><em>Check current AT fares before travel.</em></div>' +
      '<div class="detail-warning"><span class="warning-symbol" aria-hidden="true">!</span><span><strong>' + escapeHtml(scheduled) + '</strong> ' + escapeHtml(accessText) + '</span></div>' +
      '<ol class="detail-steps" aria-label="Journey itinerary">' + stepMarkup + '</ol>' + vehicleNote +
      '<button class="plan-button start-journey" id="start-journey" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s7-5.4 7-12a7 7 0 1 0-14 0c0 6.6 7 12 7 12Z"/><circle cx="12" cy="9" r="2.5"/></svg>Preview journey navigation</button>';
    $('#start-journey').addEventListener('click', openNavigationPreview);
  }

  function coordinates(field) {
    const place = state.places[field];
    if (!place || !Number.isFinite(place.lat) || !Number.isFinite(place.lng)) return null;
    return [place.lat, place.lng];
  }
  function markerIcon(number, end = false) {
    return L.divIcon({className: '', html: '<span class="map-stop-marker' + (end ? ' map-stop-marker--end' : '') + '"><span>' + number + '</span></span>', iconSize: [36,36], iconAnchor: [18,32]});
  }
  function initMap() {
    const root = $('#journey-map');
    if (!window.L) {
      root.innerHTML = '<p class="suggestion-status">The interactive map needs an internet connection. Your route preferences and options are still available.</p>';
      return;
    }
    state.map = L.map(root, {zoomControl: false, scrollWheelZoom: true, preferCanvas: true, minZoom: 4, maxZoom: 19}).setView([-36.849, 174.773], 14);
    L.control.zoom({position: 'bottomright'}).addTo(state.map);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 19, attribution: 'Tiles &copy; Esri and its data partners'
    }).addTo(state.map);
    state.map.on('click', event => {
      if (!state.mapPickTarget) return;
      const field = state.mapPickTarget;
      const name = 'Map location (' + event.latlng.lat.toFixed(4) + ', ' + event.latlng.lng.toFixed(4) + ')';
      setPlace(field, {name, lat: event.latlng.lat, lng: event.latlng.lng, kind: 'place'});
      $('#' + field + '-input').value = name;
      state.mapPickTarget = '';
      $('#journey-map').classList.remove('map-picking');
      toast(field === 'origin' ? 'Origin set from the map.' : 'Destination set from the map.');
    });
    refreshMap();
    window.setTimeout(() => state.map && state.map.invalidateSize(), 120);
  }
  function clearMapLayers() {
    state.mapLines.forEach(line => state.map.removeLayer(line));
    state.mapMarkers.forEach(marker => state.map.removeLayer(marker));
    state.mapLines = [];
    state.mapMarkers = [];
  }
  function mappableLegs(route) {
    return route ? route.legs.filter(leg => ['bus', 'train', 'ferry', 'walk', 'cycle'].includes(leg.mode) &&
      validPoint(leg.from) && validPoint(leg.to)) : [];
  }
  function requestRouteMapGeometry(route) {
    if (!route || routeGeometryRequests.has(route)) return;
    const legs = mappableLegs(route);
    if (!legs.length) return;
    routeGeometryRequests.add(route);
    route.mapGeometryStatus = 'loading';
    Promise.all(legs.map(leg => loadLegMapGeometry(leg).then(geometry => { leg.mapGeometry = geometry; })
      .catch(() => { leg.mapGeometry = {points: [], source: 'unavailable'}; })))
      .then(() => {
        route.mapGeometryStatus = 'ready';
        if (state.map && getSelectedRoute() === route) refreshMap();
      });
  }
  function updateMapRouteStatus(route) {
    const status = $('#map-route-status');
    if (!status) return;
    const legs = mappableLegs(route);
    if (!legs.length) { status.textContent = 'Plan a journey to view its route.'; return; }
    const transit = legs.filter(leg => ['bus', 'train', 'ferry'].includes(leg.mode));
    const street = legs.filter(leg => leg.mode === 'walk' || leg.mode === 'cycle');
    const transitFallback = transit.some(leg => leg.mapGeometry && leg.mapGeometry.source === 'gtfs-stops');
    const streetMissing = street.some(leg => !leg.mapGeometry || leg.mapGeometry.points.length < 2);
    let message = route.mapGeometryStatus === 'loading' ? 'Loading road, path and transit routes…'
      : route.mapGeometryStatus !== 'ready' ? 'Preparing route geometry…'
        : streetMissing ? 'A road or path route could not be loaded.'
          : transitFallback ? 'Transit follows scheduled stops; road and path routes follow OpenStreetMap.'
            : transit.length && street.length ? 'Transit shapes from AT; roads and paths from OpenStreetMap.'
              : transit.length ? 'Transit route shape from Auckland Transport.'
                : 'Road and path route from OpenStreetMap.';
    const vehicles = liveVehiclesForRoute(route);
    if (vehicles.length) message += ' ' + vehicles.length + ' live vehicle position' + (vehicles.length === 1 ? '' : 's') + ' shown.';
    else if (transit.length && state.liveStatus.vehiclesAvailable) message += ' No live vehicle position is available for this selected trip.';
    status.textContent = message;
  }
  function refreshMap() {
    const caption = (state.places.origin && state.places.origin.name || 'Origin') + ' to ' + (state.places.destination && state.places.destination.name || 'Destination');
    const captionNode = $('#map-caption');
    captionNode.textContent = caption.length > 65 ? caption.slice(0, 62) + '\u2026' : caption;
    captionNode.title = caption;
    captionNode.setAttribute('aria-label', caption);
    if (!state.map) return;
    clearMapLayers();
    const start = coordinates('origin') || [-36.844, 174.777];
    const end = coordinates('destination') || [-36.852, 174.768];
    const boundsPoints = [start, end];
    const route = getSelectedRoute();
    requestRouteMapGeometry(route);
    updateMapRouteStatus(route);
    if (route) {
      const palette = {bus: '#0073bd', train: '#005a91', ferry: '#548200', walk: '#687d89', cycle: '#548200'};
      route.legs.forEach(leg => {
        if (!leg.from || !leg.to || !validPoint(leg.from) || !validPoint(leg.to)) return;
        const from = [Number(leg.from.lat), Number(leg.from.lng)];
        const to = [Number(leg.to.lat), Number(leg.to.lng)];
        boundsPoints.push(from, to);
        const geometry = leg.mapGeometry;
        const points = geometry && geometry.points;
        if (!Array.isArray(points) || points.length < 2) {
          if (['bus', 'train', 'ferry'].includes(leg.mode)) {
            const color = leg.routeColor || palette[leg.mode] || palette.walk;
            const board = L.circleMarker(from, {radius: 5, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1})
              .bindTooltip('Board ' + escapeHtml(leg.from.name)).addTo(state.map);
            const alight = L.circleMarker(to, {radius: 5, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1})
              .bindTooltip('Alight ' + escapeHtml(leg.to.name)).addTo(state.map);
            state.mapMarkers.push(board, alight);
          }
          return;
        }
        boundsPoints.push(...points);
        const color = leg.routeColor || palette[leg.mode] || palette.walk;
        const line = L.polyline(points, {
          color, weight: ['bus', 'train', 'ferry'].includes(leg.mode) ? 6 : 4,
          opacity: .92,
          dashArray: geometry.source === 'gtfs-stops' ? '5 7' : leg.mode === 'walk' ? '3 8' : leg.mode === 'cycle' ? '10 7' : null,
          lineCap: 'round', lineJoin: 'round', interactive: true
        }).addTo(state.map);
        line.bindTooltip(escapeHtml(leg.title));
        state.mapLines.push(line);
        if (['bus', 'train', 'ferry'].includes(leg.mode)) {
          const board = L.circleMarker(from, {radius: 5, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1})
            .bindTooltip('Board ' + escapeHtml(leg.from.name)).addTo(state.map);
          const alight = L.circleMarker(to, {radius: 5, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1})
            .bindTooltip('Alight ' + escapeHtml(leg.to.name)).addTo(state.map);
          state.mapMarkers.push(board, alight);
        }
      });
      liveVehiclesForRoute(route).forEach(vehicle => {
        const transitLegs = route.legs.filter(item => ['bus','train','ferry'].includes(item.mode));
        const leg = transitLegs.find(item => item.tripId === vehicle.tripId) ||
          transitLegs[route.routeIds.findIndex(routeId => String(routeId) === vehicle.routeId)];
        const name = vehicle.label || vehicle.id || 'Auckland Transport vehicle';
        const service = leg ? [modeLabel(leg.mode), leg.routeCode].filter(Boolean).join(' ') : 'Selected service';
        const knownDestination = leg && leg.tripId === vehicle.tripId && leg.headsign ? leg.headsign : '';
        const updated = vehicle.timestamp
          ? 'Updated ' + clockAt(new Date(vehicle.timestamp > 1e12 ? vehicle.timestamp : vehicle.timestamp * 1000))
          : '';
        const icon = L.divIcon({className: 'live-vehicle-marker', html: '<span aria-hidden="true">●</span>', iconSize: [26, 26], iconAnchor: [13, 13]});
        const marker = L.marker([vehicle.lat, vehicle.lng], {icon, keyboard: true, title: name});
        const popupContent = direction => '<strong>Live ' + escapeHtml(name) + '</strong><br>' + escapeHtml(service) +
          (direction ? '<br>' + escapeHtml(direction) : '<br>Destination details loading…') +
          (updated ? '<br>' + escapeHtml(updated) : '');
        marker.bindPopup(popupContent(knownDestination ? 'Toward ' + knownDestination : ''));
        if (!knownDestination && vehicle.tripId) {
          let directionLoaded = false;
          marker.on('popupopen', async () => {
            if (directionLoaded) return;
            directionLoaded = true;
            try {
              const info = await tripInfo(vehicle.tripId);
              const headsign = info.trip_headsign || info.headsign || info.destination || '';
              marker.setPopupContent(popupContent(headsign ? 'Toward ' + headsign : 'Direction details are not available for this trip.'));
            } catch {
              marker.setPopupContent(popupContent('Direction details are not available for this trip.'));
            }
          });
        }
        marker.addTo(state.map);
        boundsPoints.push([vehicle.lat, vehicle.lng]);
        state.mapMarkers.push(marker);
      });
    }
    const startMarker = L.marker(start, {icon: markerIcon('A'), keyboard: true, title: state.places.origin && state.places.origin.name || 'Start'})
      .bindPopup('<strong>Start</strong><br>' + escapeHtml(state.places.origin && state.places.origin.name || 'Start')).addTo(state.map);
    const endMarker = L.marker(end, {icon: markerIcon('B', true), keyboard: true, title: state.places.destination && state.places.destination.name || 'Destination'})
      .bindPopup('<strong>Destination</strong><br>' + escapeHtml(state.places.destination && state.places.destination.name || 'Destination')).addTo(state.map);
    state.mapMarkers.push(startMarker, endMarker);
    const bounds = L.latLngBounds(boundsPoints);
    if (bounds.isValid()) {
      state.mapBounds = bounds;
      state.map.fitBounds(bounds.pad(.22), {maxZoom: 15, animate: false});
    }
  }

  function selectRoute(id) {
    state.selectedRoute = id;
    $$('.route-card').forEach(card => {
      const active = card.dataset.route === id;
      card.classList.toggle('is-selected', active);
      card.setAttribute('aria-pressed', String(active));
    });
    renderDetails();
    renderLiveServiceInfo();
    refreshMap();
  }
  function rememberRecentSearch() {
    const keepPlace = place => ({
      name: place.name, lat: Number(place.lat), lng: Number(place.lng), kind: place.kind || 'place',
      id: place.id || '', code: place.code || '', platform: place.platform || '',
      locationType: place.locationType, parent: place.parent || ''
    });
    const recent = {origin: keepPlace(state.places.origin), destination: keepPlace(state.places.destination)};
    const key = item => [item.origin.name.toLowerCase(), item.origin.lat, item.origin.lng,
      item.destination.name.toLowerCase(), item.destination.lat, item.destination.lng].join('|');
    const recentKey = key(recent);
    state.recentSearches = [recent].concat(state.recentSearches.filter(item => key(item) !== recentKey)).slice(0, 5);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(state.recentSearches)); } catch {}
    renderRecentSearches();
  }
  function renderSavedPlaces() {
    const root = $('#saved-place-list');
    root.replaceChildren();
    state.savedPlaces.forEach((place, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'saved-chip';
      button.textContent = place.label || place.name;
      button.title = 'Use saved place for ' + state.activeField;
      button.addEventListener('click', () => setPlace(state.activeField, place));
      root.append(button);
    });
  }
  function renderRecentSearches() {
    const section = $('#recent-searches');
    const root = $('#recent-search-list');
    if (!section || !root) return;
    root.replaceChildren();
    section.hidden = !state.recentSearches.length;
    state.recentSearches.forEach((journey, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'saved-chip recent-chip';
      button.textContent = journey.origin.name + ' → ' + journey.destination.name;
      button.title = 'Plan this recent journey';
      button.addEventListener('click', () => {
        setPlace('origin', journey.origin);
        setPlace('destination', journey.destination);
        toast('Recent journey restored.');
        runPlannerSearch();
      });
      root.append(button);
    });
  }
  function toast(message) {
    const node = $('#planner-toast');
    node.textContent = message;
    node.classList.add('is-visible');
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => node.classList.remove('is-visible'), 3600);
  }

  function openNavigationPreview() {
    const route = getSelectedRoute();
    if (!route) return;
    $('#navigation-title').textContent = state.places.destination.name;
    $('#navigation-copy').textContent = 'This is a navigation preview. Live GPS guidance, countdowns, service alerts and automatic rerouting are not connected yet.';
    const step = routeSteps(route)[0];
    $('#navigation-next-step').textContent = step ? step.title : 'Head towards your destination';
    const dialog = $('#navigation-dialog');
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }
  async function useLocation() {
    if (!navigator.geolocation) { toast('Location is not available in this browser.'); return; }
    $('#use-location').disabled = true;
    $('#use-location').textContent = 'Finding your location…';
    navigator.geolocation.getCurrentPosition(position => {
      const point = {name: 'Current location', lat: position.coords.latitude, lng: position.coords.longitude, kind: 'place'};
      setPlace('origin', point);
      $('#origin-input').value = point.name;
      $('#navigation-dialog').close();
      renderRoutes();
      toast('Your location is set as the origin. Route details remain a preview.');
      $('#use-location').disabled = false;
      $('#use-location').innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h15m-6-6 6 6-6 6"/></svg>Use my location';
    }, error => {
      $('#use-location').disabled = false;
      $('#use-location').innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h15m-6-6 6 6-6 6"/></svg>Use my location';
      toast(error.code === 1 ? 'Location access was not allowed.' : 'Could not find your location. You can still set a place on the map.');
    }, {enableHighAccuracy: true, timeout: 12000, maximumAge: 30000});
  }

  function updateWalkLabel() { $('#walk-limit-label').textContent = 'Up to ' + Number($('#max-walk').value).toFixed(1).replace('.0', '') + ' km to connect with transit'; }
  function loadPreferences() {
    try {
      const saved = JSON.parse(localStorage.getItem(PREFERENCES_KEY) || '{}');
      if (['slow','normal','fast'].includes(saved.walkPace)) $('#walk-pace').value = saved.walkPace;
      if (['easy','steady','brisk'].includes(saved.cyclePace)) $('#cycle-pace').value = saved.cyclePace;
      if ([0,0.5,1,1.5,2,2.5,3,3.5,4,4.5,5].includes(Number(saved.maxWalk))) $('#max-walk').value = String(saved.maxWalk);
      const fields = {stepFree: 'step-free', avoidHills: 'avoid-hills', protectedCycling: 'protected-cycling', reliableConnections: 'reliable-connections'};
      Object.entries(fields).forEach(([key, id]) => {
        if (typeof saved[key] === 'boolean') $('#' + id).checked = saved[key];
      });
    } catch {}
  }
  function savePreferences() {
    try {
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify({
        walkPace: $('#walk-pace').value, cyclePace: $('#cycle-pace').value, maxWalk: Number($('#max-walk').value),
        stepFree: $('#step-free').checked, avoidHills: $('#avoid-hills').checked,
        protectedCycling: $('#protected-cycling').checked, reliableConnections: $('#reliable-connections').checked
      }));
    } catch {}
  }
  function updateTime() {
    if (!state.hasSearched) { renderRoutes(); return; }
    window.clearTimeout(state.planTimer);
    state.planTimer = window.setTimeout(() => runPlannerSearch(true), 280);
  }
  async function runPlannerSearch(silent = false) {
    const defaultTimeWasRefreshed = refreshStaleDefaultTime();
    const originText = $('#origin-input').value.trim();
    const destinationText = $('#destination-input').value.trim();
    if (!originText || !destinationText) {
      toast('Add a start and destination before planning a journey.');
      (!originText ? $('#origin-input') : $('#destination-input')).focus();
      return;
    }
    const origin = state.places.origin;
    const destination = state.places.destination;
    if (!validPoint(origin) || origin.name !== originText || !validPoint(destination) || destination.name !== destinationText) {
      toast('Choose each start and destination from the suggestions or set them on the map.');
      const field = !validPoint(origin) || origin.name !== originText ? 'origin' : 'destination';
      $('#' + field + '-input').focus();
      startSearch(field, $('#' + field + '-input').value);
      return;
    }
    if (baseTime().getTime() < Date.now() - 60000) {
      state.hasSearched = true;
      state.searchPending = false;
      state.routes = [];
      state.selectedRoute = '';
      state.searchMessage = 'That travel time has passed. Choose a future date and time to find available journeys.';
      renderRoutes();
      refreshMap();
      if (!silent) toast(state.searchMessage);
      return;
    }
    rememberRecentSearch();
    const sequence = ++state.planSequence;
    state.hasSearched = true;
    state.searchPending = true;
    state.searchMessage = '';
    state.routes = [];
    state.selectedRoute = '';
    renderRoutes();
    if (window.innerWidth <= 1050) setMobileView('routes');
    $('#results-title').scrollIntoView({behavior: 'smooth', block: 'start'});
    try {
      const routes = await searchScheduledJourneys(origin, destination, baseTime());
      if (sequence !== state.planSequence) return;
      state.routes = routes;
      state.searchPending = false;
      state.selectedRoute = routes.length ? routes[0].id : '';
      renderRoutes();
      refreshMap();
      if (!silent) toast(defaultTimeWasRefreshed
        ? 'The saved departure time had passed, so it was updated to now. ' + (routes.length ? 'Journeys updated.' : state.searchMessage || 'No journeys matched the updated time.')
        : routes.length
          ? 'Scheduled journeys updated. Walking and cycling distances are estimates.'
          : state.searchMessage || 'No matching scheduled journeys were found for this time and preferences.');
    } catch (error) {
      if (sequence !== state.planSequence) return;
      state.searchPending = false;
      state.routes = [];
      state.searchMessage = error.message || 'Journey search is temporarily unavailable. Try again shortly.';
      renderRoutes();
      if (!silent) toast(state.searchMessage);
    }
  }
  function planJourney(event) {
    event.preventDefault();
    runPlannerSearch();
  }
  function setMobileView(view) {
    const layout = $('#planner-layout');
    const showMap = view === 'map';
    layout.classList.toggle('mobile-map-visible', showMap);
    $$('.view-button').forEach(button => {
      const active = button.dataset.view === view;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    if (showMap && state.map) window.setTimeout(() => {
      state.map.invalidateSize({pan: false});
      if (state.mapBounds) state.map.fitBounds(state.mapBounds.pad(.25), {maxZoom: 15, animate: false});
    }, 80);
  }
  function saveCurrentDestination() {
    const name = $('#destination-input').value.trim();
    const place = state.places.destination;
    if (!name || !place || !Number.isFinite(place.lat) || !Number.isFinite(place.lng)) {
      toast('Choose a place from search results or the map before saving it.');
      return;
    }
    if (state.savedPlaces.some(item => item.name.toLowerCase() === name.toLowerCase())) {
      toast('That place is already saved.');
      return;
    }
    state.savedPlaces.unshift({name, label: name, lat: place.lat, lng: place.lng});
    state.savedPlaces = state.savedPlaces.slice(0, 8);
    try { localStorage.setItem(SAVED_KEY, JSON.stringify(state.savedPlaces)); } catch {}
    renderSavedPlaces();
    toast('Destination saved on this device.');
  }
  async function shareJourney() {
    const url = new URL(window.location.href);
    url.searchParams.set('from', $('#origin-input').value.trim());
    url.searchParams.set('to', $('#destination-input').value.trim());
    ['fromLat','fromLng','toLat','toLng'].forEach(key => url.searchParams.delete(key));
    const origin = state.places.origin, destination = state.places.destination;
    if (validPoint(origin) && validPoint(destination)) {
      url.searchParams.set('fromLat', String(origin.lat));
      url.searchParams.set('fromLng', String(origin.lng));
      url.searchParams.set('toLat', String(destination.lat));
      url.searchParams.set('toLng', String(destination.lng));
    }
    url.searchParams.set('when', $('#travel-time').value);
    url.searchParams.set('timeMode', state.timeMode);
    url.searchParams.set('modes', $$('[data-mode]').filter(input => input.checked).map(input => input.dataset.mode).join(','));
    url.searchParams.set('vehicle', profile());
    url.searchParams.set('sort', $('#sort-routes').value);
    url.searchParams.set('maxWalk', $('#max-walk').value);
    url.searchParams.set('walkPace', $('#walk-pace').value);
    url.searchParams.set('cyclePace', $('#cycle-pace').value);
    url.searchParams.set('stepFree', String($('#step-free').checked));
    url.searchParams.set('avoidHills', String($('#avoid-hills').checked));
    url.searchParams.set('protectedCycling', String($('#protected-cycling').checked));
    url.searchParams.set('reliableConnections', String($('#reliable-connections').checked));
    try {
      await navigator.clipboard.writeText(url.toString());
      toast('Journey link copied with places, time and travel preferences.');
    } catch {
      toast('Copy this page address to share the journey preview.');
    }
  }

  function bindPlaceSearch(field) {
    const input = $('#' + field + '-input');
    const list = $('#' + field + '-suggestions');
    input.addEventListener('focus', () => { state.activeField = field; });
    input.addEventListener('input', () => {
      state.activeField = field;
      state.places[field] = null;
      startSearch(field, input.value);
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') { closeSuggestions(field); return; }
      if (event.key === 'ArrowDown' && !list.hidden) {
        event.preventDefault();
        const first = $('[data-suggestion]', list);
        if (first) first.focus();
      }
      if (event.key === 'Enter' && !list.hidden && state.suggestions[field].length) {
        event.preventDefault();
        setPlace(field, state.suggestions[field][0]);
      }
    });
    list.addEventListener('click', event => {
      const option = event.target.closest('[data-suggestion]');
      if (!option) return;
      setPlace(field, state.suggestions[field][Number(option.dataset.suggestion)]);
      input.focus();
      renderRoutes();
    });
    list.addEventListener('keydown', event => {
      if (event.key === 'Escape') { closeSuggestions(field); input.focus(); }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const options = $$('[data-suggestion]', list);
        const current = options.indexOf(document.activeElement);
        const next = Math.max(0, Math.min(options.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)));
        if (options[next]) { event.preventDefault(); options[next].focus(); }
      }
    });
  }

  function bindEvents() {
    bindPlaceSearch('origin');
    bindPlaceSearch('destination');
    $('#journey-form').addEventListener('submit', planJourney);
    $('#swap-places').addEventListener('click', () => {
      const origin = $('#origin-input').value, destination = $('#destination-input').value;
      const from = state.places.origin, to = state.places.destination;
      $('#origin-input').value = destination;
      $('#destination-input').value = origin;
      state.places.origin = to;
      state.places.destination = from;
      closeSuggestions('origin'); closeSuggestions('destination');
      updateTime();
      toast('Start and destination swapped.');
    });
    $$('[data-mode]').forEach(input => input.addEventListener('change', updateTime));
    ['sort-routes','vehicle-profile','max-walk','step-free','avoid-hills','protected-cycling','reliable-connections','walk-pace','cycle-pace','travel-time'].forEach(id => {
      const input = $('#' + id);
      const eventName = input.type === 'checkbox' || input.tagName === 'SELECT' ? 'change' : 'input';
      input.addEventListener(eventName, () => {
        if (id === 'vehicle-profile') { try { localStorage.setItem(PROFILE_KEY, profile()); } catch {} }
        if (['max-walk','step-free','avoid-hills','protected-cycling','reliable-connections','walk-pace','cycle-pace'].includes(id)) savePreferences();
        if (id === 'max-walk') updateWalkLabel();
        if (id === 'sort-routes') renderRoutes();
        else updateTime();
      });
    });
    $$('[data-time-mode]').forEach(button => button.addEventListener('click', () => {
      state.timeMode = button.dataset.timeMode;
      $$('[data-time-mode]').forEach(item => {
        const active = item === button;
        item.classList.toggle('is-active', active);
        item.setAttribute('aria-pressed', String(active));
      });
      updateTime();
    }));
    $$('[data-quick-place]').forEach(button => button.addEventListener('click', () => {
      setPlace(state.activeField, {name: button.dataset.quickPlace, lat: Number(button.dataset.lat), lng: Number(button.dataset.lng), kind: 'place'});
      renderRoutes();
    }));
    $('#save-place').addEventListener('click', saveCurrentDestination);
    $$('[data-pick]').forEach(button => button.addEventListener('click', () => {
      if (!state.map) { toast('The map is still loading. Try again in a moment.'); return; }
      state.mapPickTarget = button.dataset.pick;
      $('#journey-map').classList.add('map-picking');
      setMobileView('map');
      toast('Tap the map to set the ' + (state.mapPickTarget === 'origin' ? 'start' : 'destination') + '.');
    }));
    $$('.view-button').forEach(button => button.addEventListener('click', () => setMobileView(button.dataset.view)));
    $('#route-list').addEventListener('click', event => {
      const card = event.target.closest('[data-route]');
      if (card) selectRoute(card.dataset.route);
    });
    $('#map-recenter').addEventListener('click', () => {
      if (state.map && state.mapBounds) state.map.fitBounds(state.mapBounds.pad(.25), {maxZoom: 15});
    });
    $('#share-journey').addEventListener('click', shareJourney);
    $('#use-location').addEventListener('click', useLocation);
    document.addEventListener('click', event => {
      ['origin','destination'].forEach(field => {
        const wrapper = $('.place-field[data-place="' + field + '"]');
        if (wrapper && !wrapper.contains(event.target)) closeSuggestions(field);
      });
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && refreshStaleDefaultTime() && state.hasSearched) updateTime();
    });
    window.addEventListener('resize', () => {
      if (window.innerWidth > 1050) {
        $('#planner-layout').classList.remove('mobile-map-visible');
        $$('.view-button').forEach(button => {
          const active = button.dataset.view === 'routes';
          button.classList.toggle('is-active', active);
          button.setAttribute('aria-pressed', String(active));
        });
      }
      if (state.map) {
        state.map.invalidateSize({pan: false});
        if (state.mapBounds) state.map.fitBounds(state.mapBounds.pad(.25), {maxZoom: 15, animate: false});
      }
    });
  }

  function init() {
    setDefaultTime();
    loadPreferences();
    try {
      const saved = localStorage.getItem(PROFILE_KEY);
      if (saved && $('#vehicle-profile').querySelector('option[value="' + saved + '"]')) $('#vehicle-profile').value = saved;
    } catch {}
    renderSavedPlaces();
    renderRecentSearches();
    updateWalkLabel();
    bindEvents();
    initMap();
    renderRoutes();
    const params = new URLSearchParams(window.location.search);
    const from = params.get('from'), to = params.get('to');
    const sharedPlace = (name, prefix) => {
      const lat = params.get(prefix + 'Lat'), lng = params.get(prefix + 'Lng');
      return name && lat !== null && lng !== null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))
        ? {name, lat: Number(lat), lng: Number(lng), kind: 'place'}
        : name ? {name, lat: NaN, lng: NaN, kind: 'place'} : null;
    };
    if (from) { $('#origin-input').value = from; state.places.origin = sharedPlace(from, 'from'); }
    if (to) { $('#destination-input').value = to; state.places.destination = sharedPlace(to, 'to'); }
    const sharedTime = params.get('when');
    if (sharedTime && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(sharedTime) && !Number.isNaN(new Date(sharedTime).getTime())) $('#travel-time').value = sharedTime;
    const sharedTimeMode = params.get('timeMode');
    if (sharedTimeMode === 'depart' || sharedTimeMode === 'arrive') {
      state.timeMode = sharedTimeMode;
      $$('[data-time-mode]').forEach(button => {
        const active = button.dataset.timeMode === sharedTimeMode;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', String(active));
      });
    }
    const sharedModes = params.get('modes');
    if (sharedModes !== null) {
      const modes = new Set(sharedModes.split(','));
      $$('[data-mode]').forEach(input => { input.checked = modes.has(input.dataset.mode); });
    }
    const sharedVehicle = params.get('vehicle');
    if (['none','bike','ebike','folding','scooter'].includes(sharedVehicle)) $('#vehicle-profile').value = sharedVehicle;
    const sharedSort = params.get('sort');
    if (['balanced','fastest','transfers','walking','cycling','accessible','reliable'].includes(sharedSort)) $('#sort-routes').value = sharedSort;
    const sharedMaxWalk = Number(params.get('maxWalk'));
    if (params.has('maxWalk') && [0,0.5,1,1.5,2,2.5,3,3.5,4,4.5,5].includes(sharedMaxWalk)) $('#max-walk').value = String(sharedMaxWalk);
    const sharedWalkPace = params.get('walkPace'), sharedCyclePace = params.get('cyclePace');
    if (['slow','normal','fast'].includes(sharedWalkPace)) $('#walk-pace').value = sharedWalkPace;
    if (['easy','steady','brisk'].includes(sharedCyclePace)) $('#cycle-pace').value = sharedCyclePace;
    const sharedToggles = {stepFree: 'step-free', avoidHills: 'avoid-hills', protectedCycling: 'protected-cycling', reliableConnections: 'reliable-connections'};
    Object.entries(sharedToggles).forEach(([key, id]) => {
      if (params.get(key) === 'true' || params.get(key) === 'false') $('#' + id).checked = params.get(key) === 'true';
    });
    savePreferences();
    if (from && to && validPoint(state.places.origin) && validPoint(state.places.destination)) runPlannerSearch();
    else if (from || to) renderRoutes();
  }
  init();
})();
