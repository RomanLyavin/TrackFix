// Road snapping to OpenStreetMap roads/trails via Valhalla (FOSSGIS) map matching.
// Browser ES module, no build step and no npm dependencies.
//
// Strategy:
// 1. Simplify the trace with Ramer-Douglas-Peucker (default 1.5 m).  The public
//    FOSSGIS Valhalla accepts at most ~200 shape points per request; a 40-min
//    run (2136 points) simplifies to ~150 points, so one request is enough.
// 2. Send 200-point chunks with a 5-point overlap when the trace is longer.
// 3. Stitch the returned road shapes into one continuous ReferencePath.
// 4. Pass the road geometry to the existing TrackFixer: time, order, sensors and
//    elevation stay untouched; only coordinates that deviate more than the
//    user threshold are replaced.

import { Geo } from './geo.js';
import { ReferencePath } from './reference.js';
import { fixTrack } from './trackfixer.js';
import { ROAD_SNAP_DEFAULTS } from '../road-snap-config.js?v=1.10.0-preview1';

const VALID_PROFILES = new Set(['pedestrian', 'bicycle', 'auto']);

export class RoadSnapError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'RoadSnapError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Small async helpers
// ---------------------------------------------------------------------------

function abortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('Road snapping cancelled');
  error.name = 'AbortError';
  return error;
}

function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(abortError(signal));
    };
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        cleanup();
        reject(abortError(signal));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function withTimeout(signal, timeoutMs) {
  const controller = new AbortController();
  const timeoutError = new RoadSnapError('timeout', `Road snapping timed out after ${Math.round(timeoutMs / 1000)} s`);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutError);
  }, timeoutMs);
  const onAbort = () => controller.abort(abortError(signal));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
    timeoutError,
    didTimeout: () => timedOut
  };
}

function normalizeProfile(profile, activityType) {
  if (typeof profile === 'string') {
    const p = profile.toLowerCase().trim();
    if (['foot', 'walk', 'walking', 'hike', 'run', 'running', 'pedestrian'].includes(p)) return 'pedestrian';
    if (['cycle', 'cycling', 'bike', 'bicycle'].includes(p)) return 'bicycle';
    if (p === 'auto' || p === '') {
      // fall through to activity type detection
    } else if (VALID_PROFILES.has(p)) {
      return p;
    }
  }
  const type = (activityType || '').toString().toLowerCase();
  if (/(run|walk|hike|foot)/.test(type)) return 'pedestrian';
  if (/(bike|cycl|ride|bicycl)/.test(type)) return 'bicycle';
  return 'pedestrian';
}

function isValidPoint(point) {
  return point && Geo.isValidCoordinate(point.lat ?? null, point.lon ?? null);
}

// ---------------------------------------------------------------------------
// Polyline / geometry
// ---------------------------------------------------------------------------

/**
 * Decode a Valhalla encoded polyline (precision 6 by default).
 */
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

    coordinates.push({ lat: lat / factor, lon: lon / factor, ele: null });
  }
  return coordinates;
}

function appendVertex(path, vertex) {
  if (!vertex || !Number.isFinite(vertex.lat) || !Number.isFinite(vertex.lon)) return;
  const previous = path.length ? path[path.length - 1] : null;
  if (previous &&
      Math.abs(previous.lat - vertex.lat) < 1e-9 &&
      Math.abs(previous.lon - vertex.lon) < 1e-9) return;
  path.push({ lat: vertex.lat, lon: vertex.lon, ele: vertex.ele ?? null });
}

/**
 * Ramer-Douglas-Peucker simplification over a subset of track points.
 * Returns the original point indices that must be kept so the whole track
 * stays within `toleranceMeters` of the simplified polyline.
 */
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
      const projection = Geo.projectOnSegment(P.lat, P.lon, A.lat, A.lon, B.lat, B.lon);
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

function simplifyWithBudget(points, validIndices, toleranceMeters, maxTracePoints) {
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

function chunkIndices(indices, maxPoints, overlap) {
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

/**
 * Stitch consecutive road shapes into continuous paths.  Chunks overlap by a
 * few trace points, so the next shape starts on the same road where the
 * previous one ended.  A gap larger than `maxGapMeters` starts a new path.
 */
function stitchShapes(shapes, maxGapMeters = 80) {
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
      const distance = Geo.distanceMeters(last.lat, last.lon, shape[i].lat, shape[i].lon);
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

function buildRoadReference(shapes) {
  const paths = stitchShapes(shapes);
  if (!paths.length) return null;
  try {
    return new ReferencePath(paths);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Service requests
// ---------------------------------------------------------------------------

function buildValhallaBody(points, indices, costing) {
  return {
    shape: indices.map((index) => {
      const point = points[index];
      const shape = { lat: Number(point.lat), lon: Number(point.lon) };
      if (typeof point.timeMs === 'number' && Number.isFinite(point.timeMs)) {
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

function buildOsrmMatchUrl(points, indices, serviceUrl) {
  const coords = indices.map((index) => `${Number(points[index].lon)},${Number(points[index].lat)}`).join(';');
  const radiuses = indices.map(() => '25').join(';');
  const base = serviceUrl.replace(/\/+$/, '');
  const hasProfilePath = /\/match\/v1\/(driving|car|bike|foot)\//.test(base + '/');
  const urlBase = hasProfilePath ? base : `${base}/driving`;
  return `${urlBase}/${coords}?overview=full&geometries=geojson&radiuses=${radiuses}&gaps=ignore&tidy=true&generate_hints=false`;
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
    const detail = (json && (json.error || json.error_code || json.status || json.message || json.code)) || text.slice(0, 200);
    const code = response.status === 429 ? 'rate_limited'
      : response.status >= 500 ? 'server_error'
      : 'bad_request';
    throw new RoadSnapError(code, `Road service error (${response.status}): ${detail}`, { status: response.status, body: json });
  }
  if (expectOsrm && (!json || (json.code && json.code !== 'Ok'))) {
    const detail = (json && (json.message || json.code)) || 'Invalid response';
    throw new RoadSnapError('bad_request', `Road service error: ${detail}`, { body: json });
  }
  return json;
}

async function requestJson(ctx, url, init, expectOsrm = false) {
  const { timeoutMs, signal, fetchFn } = ctx;
  const wrap = withTimeout(signal, timeoutMs);
  try {
    const response = await fetchFn(url, { ...init, signal: wrap.signal });
    return await readJson(response, expectOsrm);
  } catch (error) {
    if (error instanceof RoadSnapError) throw error;
    if (error && error.name === 'AbortError') {
      if (signal && signal.aborted) {
        const reason = signal.reason;
        if (reason instanceof RoadSnapError) throw reason;
        throw new RoadSnapError('cancelled', 'Road snapping was cancelled');
      }
      if (wrap.didTimeout()) throw wrap.timeoutError;
      if (wrap.signal.aborted) throw wrap.timeoutError;
      throw new RoadSnapError('cancelled', 'Road snapping was cancelled');
    }
    if (error && error instanceof TypeError) {
      throw new RoadSnapError('network', 'Could not reach the road snapping service. Check your internet connection.', { cause: String(error) });
    }
    throw new RoadSnapError('network', error && error.message ? error.message : 'Road snapping request failed');
  } finally {
    wrap.cleanup();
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
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    result.set(indices[i], {
      lat,
      lon,
      type: point.type || null,
      distanceFromTracePoint: typeof point.distance_from_trace_point === 'number'
        ? point.distance_from_trace_point
        : null
    });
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
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    result.set(indices[i], {
      lat,
      lon,
      type: 'map_snap',
      distanceFromTracePoint: typeof point.distance === 'number' ? point.distance : null
    });
  }
  return result;
}

function extractValhallaShape(response) {
  if (response && typeof response.shape === 'string' && response.shape.length > 0) {
    const decoded = decodePolyline(response.shape, 6);
    if (decoded.length >= 2) return decoded;
  }
  const matched = Array.isArray(response && response.matched_points) ? response.matched_points : [];
  const fallback = [];
  for (const point of matched) {
    if (!point || point.type === 'unmatched') continue;
    appendVertex(fallback, { lat: Number(point.lat), lon: Number(point.lon), ele: null });
  }
  return fallback.length >= 2 ? fallback : null;
}

function extractOsrmShape(response) {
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
      appendVertex(vertices, {
        lat: Number(coordinate[1]),
        lon: Number(coordinate[0]),
        ele: null
      });
    }
  }
  return vertices.length >= 2 ? vertices : null;
}

async function waitForSlot(ctx) {
  const timing = ctx.timing;
  const now = Date.now();
  const waitMs = timing.lastRequestAt ? Math.max(0, ctx.minRequestIntervalMs - (now - timing.lastRequestAt)) : 0;
  if (waitMs > 0) await sleep(waitMs, ctx.signal);
  timing.lastRequestAt = Date.now();
}

async function requestChunk(ctx, indices) {
  let lastError = null;
  for (let attempt = 0; attempt < ctx.maxAttempts; attempt++) {
    if (ctx.signal && ctx.signal.aborted) throw abortError(ctx.signal);
    await waitForSlot(ctx);
    try {
      ctx.requestCounter.requests++;
      if (ctx.service === 'osrm') {
        const url = buildOsrmMatchUrl(ctx.points, indices, ctx.serviceUrl);
        const json = await requestJson(ctx, url, { method: 'GET', headers: { ...(ctx.headers || {}) } }, true);
        return {
          matched: normalizeOsrmMatchedPoints(json, indices),
          shape: extractOsrmShape(json),
          error: null
        };
      }
      const body = buildValhallaBody(ctx.points, indices, ctx.profile);
      const json = await requestJson(ctx, ctx.proxyUrl || ctx.serviceUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(ctx.headers || {}) },
        body: JSON.stringify(body)
      });
      return {
        matched: normalizeMatchedPoints(json, indices),
        shape: extractValhallaShape(json),
        error: null
      };
    } catch (error) {
      lastError = error;
      if (error && error.code === 'cancelled') throw error;
      const retryable = error && ['timeout', 'rate_limited', 'server_error', 'network'].includes(error.code);
      if (attempt < ctx.maxAttempts - 1 && retryable) {
        const backoffMs = error.code === 'rate_limited' ? 4000 * (attempt + 1) : 1200;
        await sleep(backoffMs, ctx.signal);
        continue;
      }
      break;
    }
  }
  // Service-wide failures are not caused by the chunk size: splitting the
  // trace or falling back to OSRM would just repeat the same failure many
  // times.  Report them immediately (after the retry above).
  if (lastError && (lastError.code === 'network' || lastError.code === 'rate_limited')) {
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

/**
 * Request a range of trace indices.  On failure the range is split in half
 * (down to `minSplitPoints`); every leaf that still fails gets an OSRM fallback
 * when `fallbackServiceUrl` is configured.  Returns partial results instead of
 * throwing so a single hard spot does not lose the whole track.
 */
async function requestRange(ctx, indices, failures, depth = 0) {
  const result = await requestChunk(ctx, indices);
  if (!result.error) {
    return { matched: result.matched, shapes: result.shape ? [result.shape] : [] };
  }
  if (ctx.signal && ctx.signal.aborted) throw result.error;
  if (indices.length > ctx.minSplitPoints && depth < 6) {
    const middle = Math.floor(indices.length / 2);
    const left = await requestRange(ctx, indices.slice(0, middle + 1), failures, depth + 1);
    const right = await requestRange(ctx, indices.slice(middle), failures, depth + 1);
    const merged = { matched: new Map(left.matched), shapes: [...left.shapes] };
    mergeResults(merged, right);
    return merged;
  }
  if (ctx.service === 'valhalla' && ctx.fallbackServiceUrl && ctx.fallbackServiceUrl.includes('/match/v1/')) {
    const subIndices = indices.length > 10 ? indices.slice(0, 10) : indices;
    const fallbackCtx = { ...ctx, service: 'osrm', serviceUrl: ctx.fallbackServiceUrl };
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

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

function deviationStats(points, validIndices, reference, resultLat, resultLon, threshold) {
  const radius = Math.max(500, threshold * 6);
  let sumBefore = 0;
  let sumAfter = 0;
  let maxBefore = 0;
  let maxAfter = 0;
  let offRoadBefore = 0;
  let offRoadAfter = 0;
  const considered = validIndices.length;
  for (const index of validIndices) {
    const point = points[index];
    const before = reference.nearest(point.lat, point.lon, radius);
    const beforeDistance = before ? before.distance : radius;
    sumBefore += beforeDistance;
    if (beforeDistance > maxBefore) maxBefore = beforeDistance;
    if (beforeDistance > threshold) offRoadBefore++;
    const afterPoint = { lat: resultLat[index], lon: resultLon[index] };
    const after = Geo.isValidCoordinate(afterPoint.lat, afterPoint.lon)
      ? reference.nearest(afterPoint.lat, afterPoint.lon, radius)
      : null;
    const afterDistance = after ? after.distance : radius;
    sumAfter += afterDistance;
    if (afterDistance > maxAfter) maxAfter = afterDistance;
    if (afterDistance > threshold) offRoadAfter++;
  }
  return {
    considered,
    averageDeviationBefore: considered ? sumBefore / considered : 0,
    averageDeviationAfter: considered ? sumAfter / considered : 0,
    maxDeviationBefore: maxBefore,
    maxDeviationAfter: maxAfter,
    offRoadBefore,
    offRoadAfter
  };
}

function applyMatchedCoordinates(points, matched) {
  const lat = points.map((point) => (point && Number.isFinite(point.lat) ? point.lat : null));
  const lon = points.map((point) => (point && Number.isFinite(point.lon) ? point.lon : null));
  const ele = points.map((point) => (point && Number.isFinite(point.ele) ? point.ele : null));
  const coordinateChanged = points.map(() => false);
  let fixedCoordinates = 0;
  let missingCoordinates = 0;
  for (const [index, matchedPoint] of matched) {
    const point = points[index];
    if (!point) continue;
    const hadCoordinates = Geo.isValidCoordinate(point.lat ?? null, point.lon ?? null);
    const moved = !hadCoordinates ||
      Geo.distanceMeters(point.lat, point.lon, matchedPoint.lat, matchedPoint.lon) > 0.01;
    lat[index] = matchedPoint.lat;
    lon[index] = matchedPoint.lon;
    coordinateChanged[index] = moved;
    if (!hadCoordinates) missingCoordinates++;
    else if (moved) fixedCoordinates++;
  }
  return { lat, lon, ele, coordinateChanged, elevationFilled: points.map(() => false), fixedCoordinates, missingCoordinates };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Snap a track to OSM roads/trails.
 *
 * @param {Array<object>} points Track points (lat, lon, ele, timeMs, ...).
 * @param {object} options
 * @returns {Promise<object>} { result, roadReference, profile, service, snap, warnings }
 */
function mergeDefined(base, overrides) {
  const result = { ...base };
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

export async function snapTrackToRoads(points, options = {}) {
  const cfg = mergeDefined(ROAD_SNAP_DEFAULTS, options);
  const startedAt = Date.now();
  const serviceUrl = options.serviceUrl || cfg.serviceUrl;
  const proxyUrl = options.proxyUrl || cfg.proxyUrl || '';
  const fallbackServiceUrl = options.fallbackServiceUrl || cfg.fallbackServiceUrl || '';
  const service = detectService(serviceUrl, options.service || cfg.service);
  const profile = normalizeProfile(options.profile, options.activityType);
  const maxDeviationMeters = Number.isFinite(Number(options.maxDeviationMeters))
    ? Math.max(0, Number(options.maxDeviationMeters))
    : cfg.defaultMaxDeviationMeters;
  const replaceAll = options.replaceAll === true;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : cfg.timeoutMs;
  const minRequestIntervalMs = Number.isFinite(Number(options.minRequestIntervalMs))
    ? Number(options.minRequestIntervalMs)
    : cfg.minRequestIntervalMs;
  const maxShapePointsRaw = Number.isFinite(Number(options.maxShapePoints))
    ? Number(options.maxShapePoints)
    : cfg.maxShapePoints;
  // OSRM FOSSGIS routed-foot has a strict limit of 10 trace coordinates per request.
  const maxShapePoints = service === 'osrm' ? Math.min(maxShapePointsRaw, 10) : Math.max(2, maxShapePointsRaw);
  const chunkOverlap = Number.isFinite(Number(options.chunkOverlap))
    ? Number(options.chunkOverlap)
    : cfg.chunkOverlap;
  const simplifyTolerance = Number.isFinite(Number(options.simplifyToleranceMeters))
    ? Number(options.simplifyToleranceMeters)
    : cfg.simplifyToleranceMeters;
  const maxTracePoints = Number.isFinite(Number(options.maxTracePoints))
    ? Number(options.maxTracePoints)
    : cfg.maxTracePoints;
  const signal = options.signal || null;
  const fetchFn = options.fetchImpl
    || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);

  if (!Array.isArray(points) || points.length === 0) {
    throw new RoadSnapError('invalid_input', 'Track has no points.');
  }
  if (typeof fetchFn !== 'function') {
    throw new RoadSnapError('network', 'Road snapping is not available in this environment.');
  }

  const validIndices = [];
  for (let i = 0; i < points.length; i++) {
    if (isValidPoint(points[i])) validIndices.push(i);
  }
  if (validIndices.length < 2) {
    throw new RoadSnapError('not_enough_points', 'Track has fewer than 2 valid GPS points for road snapping.');
  }

  const simplified = simplifyWithBudget(points, validIndices, simplifyTolerance, maxTracePoints);
  const traceIndices = simplified.indices;
  const chunks = chunkIndices(traceIndices, maxShapePoints, chunkOverlap);
  const warnings = [];
  const failures = [];
  const matched = new Map();
  const shapes = [];
  const ctx = {
    points,
    profile,
    service,
    serviceUrl,
    proxyUrl,
    fallbackServiceUrl,
    timeoutMs,
    minRequestIntervalMs,
    maxAttempts: 2,
    minSplitPoints: 10,
    signal,
    fetchFn,
    headers: options.headers || {},
    timing: { lastRequestAt: 0 },
    requestCounter: { requests: 0 }
  };

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    if (signal && signal.aborted) throw abortError(signal);
    const chunk = chunks[chunkIndex];
    if (typeof options.onProgress === 'function') {
      options.onProgress({
        stage: 'request',
        chunkIndex,
        chunkCount: chunks.length,
        points: chunk.length,
        tracePoints: traceIndices.length
      });
    }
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

  if (typeof options.onProgress === 'function') {
    options.onProgress({
      stage: 'fix',
      chunkIndex: chunks.length,
      chunkCount: chunks.length,
      points: validIndices.length,
      tracePoints: traceIndices.length,
      simplifiedPoints: traceIndices.length,
      elapsedMs: Date.now() - startedAt
    });
  }

  const roadReference = buildRoadReference(shapes);
  const statsBase = {
    matchedCount: matched.size,
    considered: traceIndices.length,
    offRoadBefore: 0,
    averageDeviationBefore: 0,
    averageDeviationAfter: 0,
    maxDeviationBefore: 0,
    maxDeviationAfter: 0
  };

  if (!roadReference) {
    const direct = applyMatchedCoordinates(points, matched);
    const anyChanged = direct.coordinateChanged.some(Boolean);
    const hadFailures = failures.length > 0;
    if (!anyChanged && !hadFailures) warnings.push('no_road_match');
    if (!anyChanged && hadFailures) warnings.push('road_service_unavailable');
    if (chunks.length === 1 && hadFailures && !anyChanged) {
      const first = failures[0];
      throw new RoadSnapError(first.code || 'network', first.message || 'Road service request failed');
    }
    return {
      result: {
        lat: direct.lat,
        lon: direct.lon,
        ele: direct.ele,
        coordinateChanged: direct.coordinateChanged,
        elevationFilled: direct.elevationFilled,
        stats: {
          inputPoints: points.length,
          fixedCoordinates: direct.fixedCoordinates,
          missingCoordinates: direct.missingCoordinates,
          unresolvedPoints: validIndices.length - statsBase.matchedCount,
          filledElevations: 0,
          maxDeviationBefore: 0,
          maxDeviationCapped: false
        },
        warnings,
        inserted: []
      },
      roadReference: null,
      profile,
      service: serviceUrl,
      simplify: {
        toleranceMeters: simplified.tolerance,
        tracePoints: validIndices.length,
        simplifiedPoints: traceIndices.length
      },
      snap: {
        ...statsBase,
        chunks: chunks.length,
        requests: ctx.requestCounter.requests,
        tracePoints: validIndices.length,
        simplifiedPoints: traceIndices.length,
        changedCount: direct.fixedCoordinates,
        mode: 'direct'
      },
      warnings
    };
  }

  const fixResult = fixTrack(points, roadReference, {
    maxDeviationMeters: replaceAll ? 0 : maxDeviationMeters,
    fillMissingElevation: options.fillMissingElevation === true,
    followReference: false,
    detectPauses: false,
    maxSpeedMetersPerSecond: options.maxSpeedMetersPerSecond ?? 60,
    activityType: options.activityType ?? null,
    speedLimitMetersPerSecond: options.speedLimitMetersPerSecond ?? null,
    skipGapAfter: options.skipGapAfter || null
  });

  const mergedWarnings = [...(fixResult.warnings || [])];
  for (const warning of warnings) {
    if (!mergedWarnings.includes(warning)) mergedWarnings.push(warning);
  }
  if (!matched.size && !warnings.includes('no_road_match')) mergedWarnings.push('no_road_match');

  const stats = deviationStats(
    points, validIndices, roadReference, fixResult.lat, fixResult.lon, maxDeviationMeters
  );
  const matchedRatio = traceIndices.length ? matched.size / traceIndices.length : 0;
  const partialMatch = matched.size > 0 && matchedRatio < 0.95 &&
    (stats.offRoadAfter > 0 || matchedRatio < 0.8);
  if (partialMatch && !mergedWarnings.includes('partial_road_match')) {
    mergedWarnings.push('partial_road_match');
  }
  if (stats.offRoadAfter > 0 && !mergedWarnings.includes('points_still_off_road')) {
    mergedWarnings.push('points_still_off_road');
  }

  let changedCount = 0;
  for (let i = 0; i < fixResult.coordinateChanged.length; i++) {
    if (fixResult.coordinateChanged[i]) changedCount++;
  }

  return {
    result: { ...fixResult, warnings: mergedWarnings },
    roadReference,
    profile,
    service: serviceUrl,
    simplify: {
      toleranceMeters: simplified.tolerance,
      tracePoints: validIndices.length,
      simplifiedPoints: traceIndices.length
    },
    snap: {
      ...stats,
      matchedCount: matched.size,
      considered: traceIndices.length,
      changedCount,
      chunks: chunks.length,
      requests: ctx.requestCounter.requests,
      tracePoints: validIndices.length,
      simplifiedPoints: traceIndices.length,
      mode: 'trackfixer'
    },
    warnings: mergedWarnings
  };
}

function detectService(serviceUrl, explicitService) {
  const value = (explicitService || '').toString().toLowerCase().trim();
  const url = (serviceUrl || '').toString().toLowerCase();
  if (url.includes('/match/v1/')) return 'osrm';
  if (url.includes('/trace_')) return 'valhalla';
  if (value === 'osrm' || value === 'valhalla') return value;
  return 'valhalla';
}
