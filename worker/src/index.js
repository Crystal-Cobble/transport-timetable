const AT_ORIGIN = 'https://api.at.govt.nz';
const AT_CDN_ORIGIN = 'https://web-p-ae-website-cms-cdne.azureedge.net';
const GITHUB_PAGES_ORIGIN = 'https://crystal-cobble.github.io';
const VEHICLE_PROMOTIONS_PATH = '/vehicle-promotions';
const TRAIN_VEHICLES_PATH = /^\/serviceinfo\/v1\/vehicles\/byTripId\/[^/]+\/?$/;
const APP_ORIGINS = new Set([
  'null',
  'file://',
  'app://localhost',
  'capacitor://localhost',
  'ionic://localhost',
  'https://appassets.androidplatform.net'
]);

const GTFS_PATHS = [
  /^\/gtfs\/v3\/routes\/?$/,
  /^\/gtfs\/v3\/stops\/?$/,
  /^\/gtfs\/v3\/stops\/[^/]+\/stoptrips\/?$/,
  /^\/gtfs\/v3\/trips\/[^/]+(?:\/(?:stoptimes|stops))?\/?$/,
  /^\/gtfs\/v3\/versions\/?$/,
  /^\/gtfs\/v3\/shapes\/?$/
];
const REALTIME_PATH = /^\/realtime\/legacy(?:\/(?:tripupdates|vehiclelocations|servicealerts))?\/?$/;
const QUERY_KEY = /^(?:filter\[[a-z_]+\]|page\[(?:limit|offset)\]|include_filtered_routes)$/;

function gtfsKeys(env) {
  return [env.AT_GTFS_KEY, env.AT_GTFS_KEY_SECONDARY,
    env.AT_GTFS_KEY_BACKUP_PRIMARY, env.AT_GTFS_KEY_BACKUP_SECONDARY,
    env.AT_GTFS_BACKUP_KEY, env.AT_GTFS_SECONDARY_KEY]
    .map(key => String(key || '').trim())
    .filter((key, index, keys) => key && keys.indexOf(key) === index);
}

async function isUnusableGtfsResponse(response) {
  if ([401, 403, 429].includes(response.status)) return true;
  if (!response.ok) return false;
  let body;
  try {
    body = await response.clone().json();
  } catch {
    return true;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body.errors) && body.errors.length > 0 ||
      !Object.prototype.hasOwnProperty.call(body, 'data')) return true;
  const data = body.data;
  return !Array.isArray(data) && (!data || typeof data !== 'object' || !Object.keys(data).length);
}

function originAllowed(origin) {
  return !origin
    || origin === GITHUB_PAGES_ORIGIN
    || APP_ORIGINS.has(origin)
    || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(origin);
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function jsonResponse(body, status, origin = '') {
  const headers = new Headers({'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff'});
  if (originAllowed(origin)) Object.entries(corsHeaders(origin)).forEach(([key, value]) => headers.set(key, value));
  return new Response(JSON.stringify(body), {status, headers});
}

function cacheSeconds(pathname) {
  if (pathname.startsWith('/realtime/legacy')) return pathname.endsWith('/servicealerts') ? 60 : 8;
  if (pathname.includes('/stoptrips')) return 3600;
  return 3600;
}

function routeFor(pathname, env) {
  if (pathname === VEHICLE_PROMOTIONS_PATH) {
    return {
      origin: AT_CDN_ORIGIN,
      path: '/public/mobile/vehicle-promotions.json',
      accept: 'application/json',
      cacheSeconds: 3600
    };
  }
  if (TRAIN_VEHICLES_PATH.test(pathname)) {
    return {origin: AT_ORIGIN, path: pathname, key: env.AT_TIMETABLE_KEY, accept: 'application/json', forwardQuery: true, cacheSeconds: 300};
  }
  if (GTFS_PATHS.some(pattern => pattern.test(pathname))) {
    return {origin: AT_ORIGIN, path: pathname, keys: gtfsKeys(env), accept: 'application/json', forwardQuery: true, gtfsPayload: true};
  }
  if (REALTIME_PATH.test(pathname)) {
    return {origin: AT_ORIGIN, path: pathname, key: env.AT_REALTIME_KEY, accept: 'application/json', forwardQuery: true};
  }
  return null;
}

function addCors(response, origin, cacheStatus) {
  const headers = new Headers(response.headers);
  Object.entries(corsHeaders(origin)).forEach(([key, value]) => headers.set(key, value));
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Proxy-Cache', cacheStatus);
  return new Response(response.body, {status: response.status, statusText: response.statusText, headers});
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (url.pathname === '/health' && request.method === 'GET') {
      return jsonResponse({ok: true, service: 'transport-timetable-api'}, 200, origin);
    }
    if (!originAllowed(origin)) return jsonResponse({error: 'Origin not allowed'}, 403);
    if (request.method === 'OPTIONS') return new Response(null, {status: 204, headers: corsHeaders(origin)});
    if (request.method !== 'GET') return jsonResponse({error: 'Method not allowed'}, 405, origin);

    const route = routeFor(url.pathname, env);
    if (!route) return jsonResponse({error: 'Endpoint not allowed'}, 404, origin);
    const keys = route.keys || (route.key ? [route.key] : [null]);
    if (route.forwardQuery && !keys.some(Boolean)) return jsonResponse({error: 'Worker secret is not configured'}, 503, origin);
    if (!route.forwardQuery && url.search) return jsonResponse({error: 'Query parameter not allowed'}, 400, origin);
    if (route.forwardQuery) {
      for (const [key, value] of url.searchParams) {
        if (!QUERY_KEY.test(key) || key === 'include_filtered_routes' && value !== 'true') {
          return jsonResponse({error: 'Query parameter not allowed'}, 400, origin);
        }
      }
    }

    const target = new URL(route.path + (route.forwardQuery ? url.search : ''), route.origin);
    const cache = caches.default;
    const cacheKey = new Request(target.toString(), {method: 'GET'});
    const cached = await cache.match(cacheKey);
    if (cached) return addCors(cached, origin, 'HIT');

    let upstream, invalidGtfsPayload = false;
    for (let index = 0; index < keys.length; index++) {
      try {
        const headers = {
          'Accept': request.headers.get('Accept') || route.accept,
          'User-Agent': 'transport-timetable-worker/1.0'
        };
        if (keys[index]) headers['Ocp-Apim-Subscription-Key'] = keys[index];
        upstream = await fetch(target, {headers});
      } catch {
        if (route.gtfsPayload && index < keys.length - 1) continue;
        return jsonResponse({error: 'Auckland Transport is temporarily unreachable'}, 502, origin);
      }
      const retryableError = route.gtfsPayload
        ? upstream.ok ? await isUnusableGtfsResponse(upstream) : true
        : [401, 403, 429].includes(upstream.status);
      if (!(retryableError && index < keys.length - 1)) {
        invalidGtfsPayload = route.gtfsPayload && upstream.ok && retryableError;
        break;
      }
      try { await upstream.body?.cancel(); } catch {}
    }

    if (!upstream.ok) return jsonResponse({error: 'Auckland Transport request failed', status: upstream.status}, upstream.status, origin);
    if (invalidGtfsPayload) return jsonResponse({error: 'Auckland Transport returned no usable GTFS data'}, 502, origin);
    const headers = new Headers(upstream.headers);
    headers.delete('Set-Cookie');
    headers.set('Cache-Control', `public, max-age=${route.cacheSeconds || cacheSeconds(url.pathname)}`);
    headers.set('X-Content-Type-Options', 'nosniff');
    const response = new Response(upstream.body, {status: upstream.status, statusText: upstream.statusText, headers});
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
    return addCors(response, origin, 'MISS');
  }
};
