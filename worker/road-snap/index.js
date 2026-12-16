// TrackFix road-snap Cloudflare Worker.
//
// Routes:
//   GET  /health     - liveness probe
//   POST /snap       - transparent Valhalla trace_attributes proxy for the web app
//   POST /road-snap  - full road-snap pipeline for Android: accepts the whole
//                      track, simplifies/chunks it, requests Valhalla over
//                      Cloudflare's outbound fetch (HTTP/1.1 is stable unlike
//                      browser HTTP/2 keep-alive) and returns stitched road
//                      geometry; TrackFixer runs on the device.
import {
  ROAD_SNAP_DEFAULTS,
  RoadSnapError,
  snapGeometry
} from './road-snap.js';

const VERSION = '1.0.0';
const MAX_PROXY_BODY_BYTES = 1024 * 1024;
const MAX_ROAD_SNAP_BODY_BYTES = 2 * 1024 * 1024;
const PROXY_TIMEOUT_MS = 20000;

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    ...extra
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    })
  });
}

function errorResponse(code, message, status, details = null) {
  const body = { ok: false, error: { code, message } };
  if (details) body.details = details;
  return jsonResponse(body, status);
}

function statusForCode(code) {
  switch (code) {
    case 'invalid_input':
    case 'invalid_json':
    case 'not_enough_points':
      return 400;
    case 'no_match':
      return 422;
    case 'rate_limited':
      return 429;
    case 'timeout':
      return 504;
    case 'too_many_requests':
      return 429;
    default:
      return 502;
  }
}

async function handleSnapProxy(request, env) {
  if (request.method !== 'POST') {
    return errorResponse('method_not_allowed', 'POST is required.', 405);
  }
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_PROXY_BODY_BYTES) {
    return errorResponse('payload_too_large', 'Request body is too large.', 413);
  }
  let body;
  try {
    body = await request.text();
  } catch {
    return errorResponse('bad_request', 'Cannot read request body.', 400);
  }
  if (!body || body.length === 0) {
    return errorResponse('bad_request', 'Empty request body.', 400);
  }
  if (body.length > MAX_PROXY_BODY_BYTES) {
    return errorResponse('payload_too_large', 'Request body is too large.', 413);
  }

  const target = (env && env.VALHALLA_URL) || ROAD_SNAP_DEFAULTS.valhallaUrl;
  // Call globalThis.fetch as a method: Cloudflare Workers throws "Illegal
  // invocation" when the global fetch function is called detached.
  const fetchFn = env && typeof env.fetchImpl === 'function'
    ? env.fetchImpl
    : (url, init) => globalThis.fetch(url, init);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, PROXY_TIMEOUT_MS);
  const started = Date.now();
  try {
    const upstream = await fetchFn(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': ROAD_SNAP_DEFAULTS.userAgent
      },
      body,
      signal: controller.signal
    });
    const text = await upstream.text();
    console.log(`POST /snap ${body.length} -> ${upstream.status} ${Date.now() - started} ms`);
    return new Response(text, {
      status: upstream.status,
      headers: corsHeaders({
        'Content-Type': upstream.headers.get('Content-Type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      })
    });
  } catch (error) {
    const timedOutNow = timedOut || (error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
    console.log(`POST /snap -> ${timedOutNow ? 504 : 502} ${Date.now() - started} ms ${error && error.message}`);
    if (timedOutNow) {
      return errorResponse('timeout', 'Road service timed out.', 504);
    }
    return errorResponse('network', 'Could not reach the road service.', 502);
  } finally {
    clearTimeout(timer);
  }
}

function clampNumber(value, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : null;
}

async function handleRoadSnap(request, env) {
  if (request.method !== 'POST') {
    return errorResponse('method_not_allowed', 'POST is required.', 405);
  }
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_ROAD_SNAP_BODY_BYTES) {
    return errorResponse('payload_too_large', 'Request body is too large.', 413);
  }
  let raw;
  try {
    raw = await request.text();
  } catch {
    return errorResponse('bad_request', 'Cannot read request body.', 400);
  }
  if (raw.length > MAX_ROAD_SNAP_BODY_BYTES) {
    return errorResponse('payload_too_large', 'Request body is too large.', 413);
  }
  let payload;
  try {
    payload = raw ? JSON.parse(raw) : null;
  } catch {
    return errorResponse('invalid_json', 'Request body must be valid JSON.', 400);
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.points)) {
    return errorResponse('invalid_input', 'Field "points" must be an array.', 400);
  }

  const options = {
    profile: payload.profile,
    activityType: payload.activityType
  };
  if (env && typeof env.fetchImpl === 'function') options.fetchImpl = env.fetchImpl;
  const tolerance = clampNumber(payload.simplifyToleranceMeters, 0.5, 5);
  if (tolerance !== null) options.simplifyToleranceMeters = tolerance;

  const started = Date.now();
  try {
    const result = await snapGeometry(payload.points, options);
    console.log(`POST /road-snap ${payload.points.length} pts -> 200 ${Date.now() - started} ms ` +
      `(chunks=${result.stats.chunks}, requests=${result.stats.requests}, paths=${result.paths.length})`);
    return jsonResponse({ ok: true, version: VERSION, ...result }, 200);
  } catch (error) {
    const known = error instanceof RoadSnapError;
    const code = known ? error.code : 'internal_error';
    const message = known ? error.message : 'Internal road-snap error.';
    const status = known ? statusForCode(code) : 500;
    console.log(`POST /road-snap ${payload.points.length} pts -> ${status} ${Date.now() - started} ms ` +
      `${code}: ${message}`);
    return errorResponse(code, message, status, known ? error.details : null);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (request.method === 'GET' && (path === '/' || path === '/health')) {
      return jsonResponse({
        ok: true,
        service: 'trackfix-road-snap',
        version: VERSION,
        routes: ['/snap', '/road-snap']
      });
    }
    if (path === '/snap') {
      return handleSnapProxy(request, env);
    }
    if (path === '/road-snap') {
      return handleRoadSnap(request, env);
    }
    return errorResponse('not_found', 'Unknown route.', 404);
  }
};
