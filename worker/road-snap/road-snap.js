// Road snapping pipeline for the Cloudflare Worker.
//
// The Android app sends the whole track; this module simplifies it with
// Ramer-Douglas-Peucker, splits it into <=200-point chunks for the public
// FOSSGIS Valhalla endpoint, stitches the returned road shapes and returns
// ready road geometry.  Coordinate correction itself stays on the device
// (TrackFixer), so timestamps, sensors and elevation are never uploaded and
// never rewritten by the server.
//
// Pure functions and dependency injection (fetchImpl) keep this testable with
// node --test.

const EARTH_RADIUS_M = 6371008.8;

export const ROAD_SNAP_DEFAULTS = {
  valhallaUrl: 'https://valhalla1.openstreetmap.de/trace_attributes',
  // OSRM FOSSGIS is only a fallback for a faulty chunk of <=10 points.
  fallbackOsrmUrl: 'https://routing.openstreetmap.de/routed-foot/match/v1/driving',
  timeoutMs: 10000,
  maxAttempts: 2,
  maxShapePoints: 200,
  chunkOverlap: 5,
  simplifyToleranceMeters: 1.5,
  maxTracePoints: 1200,
  minSplitPoints: 10,
  maxRequests: 40,
  minRequestIntervalMs: 250,
  maxPoints: 30000,
  userAgent: 'TrackFix-RoadSnap/1.0 (https://github.com/RomanLyavin/TrackFix)'
};

export class RoadSnapError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'RoadSnapError';
    this.code = code;
    this.details = details;
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isValidCoordinate(lat, lon) {
  if (!isFiniteNumber(lat) || !isFiniteNumber(lon)) return false;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
  // Broken GPX/FIT files often contain 0/0 placeholders.
  return !(Math.abs(lat) < 1e-7 && Math.abs(lon) < 1e-7);
}

export function distanceMeters(lat1, lon1, lat2, lon2) {
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const sLat = Math.sin(dLat / 2);
  const sLon = Math.sin(dLon / 2);
  const a = Math.min(1, Math.max(0,
    sLat * sLat + Math.cos(p1) * Math.cos(p2) * sLon * sLon));
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function projectOnSegment(lat, lon, aLat, aLon, bLat, bLon) {
  const midLat = (aLat + bLat) / 2;
  const mPerDegLat =
    111132.92 -
    559.82 * Math.cos((2 * midLat * Math.PI) / 180) +
    1.175 * Math.cos((4 * midLat * Math.PI) / 180) -
    0.0023 * Math.cos((6 * midLat * Math.PI) / 180);
  const mPerDegLon =
    111412.84 * Math.cos((midLat * Math.PI) / 180) -
    93.5 * Math.cos((3 * midLat * Math.PI) / 180) +
    0.118 * Math.cos((5 * midLat * Math.PI) / 180);

  const x = (lon - aLon) * mPerDegLon;
  const y = (lat - aLat) * mPerDegLat;
  const x2 = (bLon - aLon) * mPerDegLon;
  const y2 = (bLat - aLat) * mPerDegLat;
  const lengthSq = x2 * x2 + y2 * y2;
  const t = lengthSq <= 1e-12
    ? 0
    : Math.min(1, Math.max(0, (x * x2 + y * y2) / lengthSq));
  const closestLat = aLat + (bLat - aLat) * t;
  const closestLon = aLon + (bLon - aLon) * t;
  const px = x - t * x2;
  const py = y - t * y2;
  return { t, distance: Math.hypot(px, py), lat: closestLat, lon: closestLon };
}

export function normalizeProfile(profile, activityType) {
  if (typeof profile === 'string') {
    const p = profile.toLowerCase().trim();
    if (['foot', 'walk', 'walking', 'hike', 'run', 'running', 'pedestrian'].includes(p)) {
      return 'pedestrian';
    }
    if (['cycle', 'cycling', 'bike', 'bicycle'].includes(p)) return 'bicycle';
    if (p === 'auto' || p === '') {
      // Fall through to activity type detection.
    } else if (['pedestrian', 'bicycle'].includes(p)) {
      return p;
    }
  }
  const type = (activityType || '').toString().toLowerCase();
  if (/(bike|cycl|ride|bicycl)/.test(type)) return 'bicycle';
  if (/(run|walk|hike|foot)/.test(type)) return 'pedestrian';
  return 'pedestrian';
}

export function decodePolyline(encoded, precision = 6) {
  if (typeof encoded !== 'string' || encoded.length === 0) return [];
  const factor = Math.pow(10, precision);
  const coordinates = [];
  let index = 0;
  let lat = 0;
  let lon = 0;
  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let byte;
    do {
      if (index >= encoded.length) return coordinates;
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const dlat = (result & 1) ? ~(result >> 1) : (result >> 1);
    lat += dlat;

    result = 0;
    shift = 0;
    do {
      if (index >= encoded.length) return coordinates;
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const dlon = (result & 1) ? ~(result >> 1) : (result >> 1);
    lon += dlon;

    coordinates.push({ lat: lat / factor, lon: lon / factor });
  }
  return coordinates;
}

export function simplifyTrace(points, validIndices, toleranceMeters) {
  const indices = Array.isArray(validIndices) ? validIndices : [];
  const n = indices.length;
  if (n <= 2 || !(toleranceMeters > 0)) return indices.slice();
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b - a < 2) continue;
    const A = points[indices[a]];
    const B = points[indices[b]];
    let maxDistance = -1;
    let maxIndex = -1;
    for (let i = a + 1; i < b; i++) {
      const P = points[indices[i]];
      const projection = projectOnSegment(P.lat, P.lon, A.lat, A.lon, B.lat, B.lon);
      if (projection.distance > maxDistance) {
        maxDistance = projection.distance;
        maxIndex = i;
      }
    }
    if (maxDistance > toleranceMeters) {
      keep[maxIndex] = 1;
      stack.push([a, maxIndex], [maxIndex, b]);
    }
  }
  const result = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) result.push(indices[i]);
  }
  return result;
}

export function simplifyWithBudget(points, validIndices, toleranceMeters, maxTracePoints) {
  let tolerance = toleranceMeters > 0 ? toleranceMeters : 0;
  let result = tolerance > 0
    ? simplifyTrace(points, validIndices, tolerance)
    : validIndices.slice();
  let guard = 0;
  while (maxTracePoints > 0 && result.length > maxTracePoints && guard < 12) {
    tolerance = tolerance > 0 ? tolerance * 1.5 : 1.0;
    result = simplifyTrace(points, validIndices, tolerance);
    guard++;
  }
  return { indices: result, tolerance };
}

export function chunkIndices(indices, maxPoints, overlap) {
  if (indices.length <= maxPoints) return [indices.slice()];
  const chunks = [];
  const step = Math.max(1, maxPoints - Math.max(0, Math.min(overlap, maxPoints - 1)));
  for (let start = 0; start < indices.length; start += step) {
    const end = Math.min(indices.length, start + maxPoints);
    chunks.push(indices.slice(start, end));
    if (end >= indices.length) break;
  }
  return chunks;
}

function appendVertex(path, vertex) {
  if (!vertex || !Number.isFinite(vertex.lat) || !Number.isFinite(vertex.lon)) return;
  const previous = path.length ? path[path.length - 1] : null;
  if (previous &&
      Math.abs(previous.lat - vertex.lat) < 1e-9 &&
      Math.abs(previous.lon - vertex.lon) < 1e-9) {
    return;
  }
  path.push({ lat: vertex.lat, lon: vertex.lon });
}

export function stitchShapes(shapes, maxGapMeters = 80) {
  const paths = [];
  let current = null;
  for (const shape of shapes) {
    if (!Array.isArray(shape) || shape.length < 2) continue;
    if (!current) {
      current = [];
      paths.push(current);
      for (const vertex of shape) appendVertex(current, vertex);
      continue;
    }
    const last = current[current.length - 1];
    const limit = Math.max(2, Math.min(shape.length, Math.floor(shape.length * 0.6) + 1));
    let bestIndex = -1;
    let bestDistance = Infinity;
    for (let i = 0; i < limit; i++) {
      const distance = distanceMeters(last.lat, last.lon, shape[i].lat, shape[i].lon);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = i;
      }
    }
    if (bestIndex >= 0 && bestDistance <= maxGapMeters) {
      for (let i = bestIndex + 1; i < shape.length; i++) appendVertex(current, shape[i]);
    } else {
      current = [];
      paths.push(current);
      for (const vertex of shape) appendVertex(current, vertex);
    }
  }
  return paths.filter((path) => path.length >= 2);
}

export function buildValhallaBody(points, indices, costing) {
  return {
    shape: indices.map((index) => {
      const point = points[index];
      const shape = { lat: Number(point.lat), lon: Number(point.lon) };
      if (isFiniteNumber(point.timeMs)) {
        shape.time = Math.round(point.timeMs / 1000);
      }
      return shape;
    }),
    costing,
    shape_match: 'map_snap',
    costing_options: {
      [costing]: {
        gps_accuracy: 50,
        search_radius: 50
      }
    },
    filters: {
      attributes: [
        'edge.way_id',
        'matched.point',
        'matched.type',
        'shape'
      ],
      action: 'include'
    },
    units: 'kilometers'
  };
}

export function buildOsrmMatchUrl(points, indices, serviceUrl) {
  const coords = indices
    .map((index) => `${Number(points[index].lon)},${Number(points[index].lat)}`)
    .join(';');
  const radiuses = indices.map(() => '25').join(';');
  const base = serviceUrl.replace(/\/+$/, '');
  const hasProfilePath = /\/match\/v1\/(driving|car|bike|foot)\//.test(base + '/');
  const urlBase = hasProfilePath ? base : `${base}/driving`;
  return `${urlBase}/${coords}?overview=full&geometries=geojson&radiuses=${radiuses}` +
    '&gaps=ignore&tidy=true&generate_hints=false';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAbortError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
}

async function readJson(response, expectOsrm = false) {
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!response.ok) {
    const detail = (json && (json.error || json.error_code || json.status || json.message || json.code)) ||
      text.slice(0, 200);
    const code = response.status === 429 ? 'rate_limited'
      : response.status >= 500 ? 'server_error'
      : 'bad_request';
    throw new RoadSnapError(code, `Road service error (${response.status}): ${detail}`, {
      status: response.status
    });
  }
  if (expectOsrm && (!json || (json.code && json.code !== 'Ok'))) {
    const detail = (json && (json.message || json.code)) || 'Invalid response';
    throw new RoadSnapError('bad_request', `Road service error: ${detail}`);
  }
  return json;
}

async function requestJson(ctx, url, init, expectOsrm = false) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ctx.timeoutMs);
  try {
    const response = await ctx.fetchFn(url, {
      ...init,
      headers: { ...(ctx.headers || {}), ...(init.headers || {}) },
      signal: controller.signal
    });
    return await readJson(response, expectOsrm);
  } catch (error) {
    if (error instanceof RoadSnapError) throw error;
    if (timedOut || isAbortError(error)) {
      throw new RoadSnapError('timeout', `Road snapping timed out after ${Math.round(ctx.timeoutMs / 1000)} s`);
    }
    throw new RoadSnapError(
      'network',
      error && error.message ? error.message : 'Road snapping request failed',
      { cause: String(error) }
    );
  } finally {
    clearTimeout(timer);
  }
}

function normalizeMatchedPoints(response, indices) {
  const matched = Array.isArray(response && response.matched_points) ? response.matched_points : [];
  const result = new Map();
  for (let i = 0; i < Math.min(indices.length, matched.length); i++) {
    const point = matched[i];
    if (!point || point.type === 'unmatched') continue;
    const lat = Number(point.lat);
    const lon = Number(point.lon);
    if (!isValidCoordinate(lat, lon)) continue;
    result.set(indices[i], { lat, lon, type: point.type || null });
  }
  return result;
}

function normalizeOsrmMatchedPoints(response, indices) {
  const tracepoints = Array.isArray(response && response.tracepoints) ? response.tracepoints : [];
  const result = new Map();
  for (let i = 0; i < Math.min(indices.length, tracepoints.length); i++) {
    const point = tracepoints[i];
    if (!point || !Array.isArray(point.location) || point.location.length < 2) continue;
    const lon = Number(point.location[0]);
    const lat = Number(point.location[1]);
    if (!isValidCoordinate(lat, lon)) continue;
    result.set(indices[i], { lat, lon, type: 'map_snap' });
  }
  return result;
}

export function extractValhallaShape(response) {
  if (response && typeof response.shape === 'string' && response.shape.length > 0) {
    const decoded = decodePolyline(response.shape, 6);
    if (decoded.length >= 2) return decoded;
  }
  const matched = Array.isArray(response && response.matched_points) ? response.matched_points : [];
  const fallback = [];
  for (const point of matched) {
    if (!point || point.type === 'unmatched') continue;
    appendVertex(fallback, { lat: Number(point.lat), lon: Number(point.lon) });
  }
  return fallback.length >= 2 ? fallback : null;
}

export function extractOsrmShape(response) {
  const matchings = Array.isArray(response && response.matchings) ? response.matchings : [];
  const vertices = [];
  for (const matching of matchings) {
    const geometry = matching && matching.geometry;
    const coords = geometry && geometry.type === 'LineString' && Array.isArray(geometry.coordinates)
      ? geometry.coordinates
      : null;
    if (!coords) continue;
    for (const coordinate of coords) {
      if (!Array.isArray(coordinate) || coordinate.length < 2) continue;
      appendVertex(vertices, { lat: Number(coordinate[1]), lon: Number(coordinate[0]) });
    }
  }
  return vertices.length >= 2 ? vertices : null;
}

async function waitForSlot(ctx) {
  const now = Date.now();
  const waitMs = ctx.timing.lastRequestAt
    ? Math.max(0, ctx.minRequestIntervalMs - (now - ctx.timing.lastRequestAt))
    : 0;
  if (waitMs > 0) await sleep(waitMs);
  ctx.timing.lastRequestAt = Date.now();
}

async function requestChunk(ctx, indices) {
  let lastError = null;
  for (let attempt = 0; attempt < ctx.maxAttempts; attempt++) {
    if (ctx.requestCounter.requests >= ctx.maxRequests) {
      throw new RoadSnapError('too_many_requests', 'Road snapping request budget exceeded');
    }
    await waitForSlot(ctx);
    try {
      ctx.requestCounter.requests++;
      if (ctx.service === 'osrm') {
        const url = buildOsrmMatchUrl(ctx.points, indices, ctx.osrmUrl);
        const json = await requestJson(ctx, url, {
          method: 'GET',
          headers: { Accept: 'application/json' }
        }, true);
        return {
          matched: normalizeOsrmMatchedPoints(json, indices),
          shape: extractOsrmShape(json),
          error: null
        };
      }
      const body = buildValhallaBody(ctx.points, indices, ctx.profile);
      const json = await requestJson(ctx, ctx.valhallaUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(body)
      });
      return {
        matched: normalizeMatchedPoints(json, indices),
        shape: extractValhallaShape(json),
        error: null
      };
    } catch (error) {
      lastError = error;
      const retryable = error && ['timeout', 'rate_limited', 'server_error', 'network'].includes(error.code);
      if (attempt < ctx.maxAttempts - 1 && retryable) {
        const backoffMs = error.code === 'rate_limited' ? 2500 * (attempt + 1) : 1000;
        await sleep(backoffMs);
        continue;
      }
      break;
    }
  }
  // Service-wide failures are not caused by chunk size: splitting the trace or
  // falling back to OSRM would just repeat the same failure many times and can
  // keep a request hanging for minutes (Android clients then time out).
  if (lastError && ['network', 'rate_limited', 'timeout'].includes(lastError.code)) {
    throw lastError;
  }
  return { matched: new Map(), shape: null, error: lastError };
}

function mergeResults(target, source) {
  for (const [index, point] of source.matched) {
    if (!target.matched.has(index)) target.matched.set(index, point);
  }
  if (source.shape) target.shapes.push(source.shape);
  if (Array.isArray(source.shapes)) {
    for (const shape of source.shapes) target.shapes.push(shape);
  }
}

async function requestRange(ctx, indices, failures, depth = 0) {
  const result = await requestChunk(ctx, indices);
  if (!result.error) {
    return { matched: result.matched, shapes: result.shape ? [result.shape] : [] };
  }
  if (indices.length > ctx.minSplitPoints && depth < 6) {
    const middle = Math.floor(indices.length / 2);
    const left = await requestRange(ctx, indices.slice(0, middle + 1), failures, depth + 1);
    const right = await requestRange(ctx, indices.slice(middle), failures, depth + 1);
    const merged = { matched: new Map(left.matched), shapes: [...left.shapes] };
    mergeResults(merged, right);
    return merged;
  }
  if (ctx.service === 'valhalla' && ctx.osrmUrl) {
    const subIndices = indices.length > 10 ? indices.slice(0, 10) : indices;
    const fallbackCtx = { ...ctx, service: 'osrm' };
    const fallback = await requestChunk(fallbackCtx, subIndices);
    if (!fallback.error && (fallback.matched.size > 0 || fallback.shape)) {
      const matched = new Map(fallback.matched);
      const shapes = fallback.shape ? [fallback.shape] : [];
      if (indices.length > subIndices.length) {
        const rest = await requestRange(ctx, indices.slice(subIndices.length), failures, depth + 1);
        mergeResults({ matched, shapes }, rest);
      }
      return { matched, shapes };
    }
  }
  failures.push({
    code: (result.error && result.error.code) || 'error',
    message: (result.error && result.error.message) || 'request failed'
  });
  return { matched: new Map(), shapes: [] };
}

/**
 * Snap a full track to OSM roads/trails.
 *
 * @param {Array<{lat:number, lon:number, timeMs?:number}>} points
 * @param {object} options
 * @returns {Promise<{paths: Array<Array<{lat:number, lon:number}>>, profile:string,
 *   service:string, stats:object, warnings:string[]}>}
 */
export async function snapGeometry(points, options = {}) {
  if (!Array.isArray(points) || points.length === 0) {
    throw new RoadSnapError('invalid_input', 'Track has no points.');
  }
  if (points.length > ROAD_SNAP_DEFAULTS.maxPoints) {
    throw new RoadSnapError('invalid_input', 'Track has too many points.');
  }
  const nativeFetch = globalThis.fetch;
  const fetchFn = options.fetchImpl ||
    (typeof nativeFetch === 'function'
      ? (url, init) => globalThis.fetch(url, init)
      : null);
  if (typeof fetchFn !== 'function') {
    throw new RoadSnapError('network', 'Road snapping fetch is unavailable.');
  }
  const profile = normalizeProfile(options.profile, options.activityType);
  const valhallaUrl = options.valhallaUrl || ROAD_SNAP_DEFAULTS.valhallaUrl;
  const osrmUrl = options.fallbackOsrmUrl === '' ? '' : (options.fallbackOsrmUrl || ROAD_SNAP_DEFAULTS.fallbackOsrmUrl);
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : ROAD_SNAP_DEFAULTS.timeoutMs;
  const simplifyTolerance = Number.isFinite(Number(options.simplifyToleranceMeters)) &&
    Number(options.simplifyToleranceMeters) >= 0
    ? Number(options.simplifyToleranceMeters)
    : ROAD_SNAP_DEFAULTS.simplifyToleranceMeters;
  const maxTracePoints = Number.isFinite(Number(options.maxTracePoints)) && Number(options.maxTracePoints) > 0
    ? Math.min(Number(options.maxTracePoints), ROAD_SNAP_DEFAULTS.maxTracePoints)
    : ROAD_SNAP_DEFAULTS.maxTracePoints;

  const validIndices = [];
  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    if (point && isValidCoordinate(Number(point.lat), Number(point.lon))) validIndices.push(i);
  }
  if (validIndices.length < 2) {
    throw new RoadSnapError('not_enough_points', 'Track has fewer than 2 valid GPS points.');
  }

  const simplified = simplifyWithBudget(points, validIndices, simplifyTolerance, maxTracePoints);
  const traceIndices = simplified.indices;
  const chunks = chunkIndices(traceIndices, ROAD_SNAP_DEFAULTS.maxShapePoints, ROAD_SNAP_DEFAULTS.chunkOverlap);
  const ctx = {
    points,
    profile,
    service: 'valhalla',
    valhallaUrl,
    osrmUrl,
    timeoutMs,
    maxAttempts: ROAD_SNAP_DEFAULTS.maxAttempts,
    minSplitPoints: ROAD_SNAP_DEFAULTS.minSplitPoints,
    maxRequests: ROAD_SNAP_DEFAULTS.maxRequests,
    minRequestIntervalMs: Number.isFinite(Number(options.minRequestIntervalMs))
      ? Math.max(0, Number(options.minRequestIntervalMs))
      : ROAD_SNAP_DEFAULTS.minRequestIntervalMs,
    fetchFn,
    headers: { 'User-Agent': ROAD_SNAP_DEFAULTS.userAgent },
    timing: { lastRequestAt: 0 },
    requestCounter: { requests: 0 }
  };

  const warnings = [];
  const failures = [];
  const matched = new Map();
  const shapes = [];
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex];
    const chunkFailures = [];
    const chunkResult = await requestRange(ctx, chunk, chunkFailures);
    mergeResults({ matched, shapes }, chunkResult);
    if (chunkFailures.length > 0) {
      const first = chunkFailures[0];
      if (chunkResult.matched.size === 0 && chunkResult.shapes.length === 0) {
        warnings.push(`chunk_${chunkIndex + 1}_failed:${first.code}`);
      } else {
        warnings.push(`chunk_${chunkIndex + 1}_partial:${first.code}`);
      }
      for (const failure of chunkFailures) failures.push(failure);
    }
  }

  const paths = stitchShapes(shapes);
  const matchedRatio = traceIndices.length ? matched.size / traceIndices.length : 0;
  if (matched.size > 0 && matchedRatio < 0.95) warnings.push('partial_match');
  if (matched.size === 0 && warnings.length === 0) warnings.push('no_matched_points');

  if (!paths.length) {
    if (failures.length > 0) {
      const first = failures[0];
      throw new RoadSnapError(first.code || 'road_service_unavailable',
        first.message || 'Road service request failed', { warnings });
    }
    throw new RoadSnapError('no_match', 'Road service returned no road geometry.', { warnings });
  }

  return {
    paths,
    profile,
    service: 'valhalla',
    stats: {
      inputPoints: points.length,
      validPoints: validIndices.length,
      simplifiedPoints: traceIndices.length,
      toleranceMeters: simplified.tolerance,
      chunks: chunks.length,
      requests: ctx.requestCounter.requests,
      matchedCount: matched.size,
      shapes: shapes.length
    },
    warnings
  };
}
